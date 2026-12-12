/**
 * Worker の子プロセスの出口を OS のファイアウォール（iptables）でも制限する（本体側。Linux の root のときだけ）。
 * egress.ts の制限は vm の中の fetch / WebSocket にしか効かず、vm から抜け出したコードは子プロセスから生のソケットを開ける
 * （Node の権限モデルはネットワークを制限しない）。そこで、子のユーザー（uid FIRST_UID〜LAST_UID）からの接続は、
 * egress.ts と同じ宛先（ループバック・プライベートネットワーク・クラウドのメタデータなど）をカーネルで拒否する。
 * 名前解決だけは /etc/resolv.conf のネームサーバーの 53 番に限って許す
 * （Docker の 127.0.0.11 は DNAT で別のポートに向くので、NAT の前の宛先で照らす）。
 * Docker では NET_ADMIN ケーパビリティが要る（compose.yml の cap_add）。使えないときは起動ログに警告を出し、vm の中の制限だけになる
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { BLOCKED_IPV4, BLOCKED_IPV6 } from "./egress.ts";
import { FIRST_UID, isRoot, LAST_UID } from "./process.ts";

/** 子のユーザーからの接続を振り分ける、filter テーブルの独自チェーン */
export const CHAIN = "KANZUME_EGRESS";

export interface FirewallRule {
  family: 4 | 6;
  args: string[];
}

export type Exec = (file: string, args: string[]) => Promise<{ ok: boolean; error: string }>;

export interface FirewallOptions {
  /** コマンドの実行（テストで差し替える） */
  exec?: Exec;
  /** ネームサーバーを読むファイル（既定は /etc/resolv.conf） */
  resolvConf?: string;
  /** IPv6 の規則も入れるか（既定は、IPv6 のアドレスを 1 つでも持っていれば入れる） */
  ipv6?: boolean;
}

export type FirewallStatus = { active: true; tools: string[]; nameservers: string[] } | { active: false; reason: string };

const OWNER = ["-m", "owner", "--uid-owner", `${FIRST_UID}-${LAST_UID}`];
const INSERT_JUMP = ["-I", "OUTPUT", "1", ...OWNER, "-j", CHAIN];
const DELETE_JUMP = ["-D", "OUTPUT", ...OWNER, "-j", CHAIN];
/** 先にあるものから順に試す（Alpine はどちらの backend も入れられる） */
const TOOLS = { 4: ["iptables", "iptables-nft", "iptables-legacy"], 6: ["ip6tables", "ip6tables-nft", "ip6tables-legacy"] } as const;
/** xtables のロックを待つ秒数 */
const WAIT = ["-w", "5"];

/** IPv4 のサブネットを IPv6 に埋め込んだ形（NAT64 64:ff9b::/96・6to4 2002::/16）。egress.ts の embeddedIpv4 と対 */
function embedded(address: string, prefix: number): string[] {
  const [a, b, c, d] = address.split(".").map(Number);
  const hi = ((a << 8) | b).toString(16);
  const lo = ((c << 8) | d).toString(16);
  return [`64:ff9b::${hi}:${lo}/${96 + prefix}`, `2002:${hi}:${lo}::/${16 + prefix}`];
}

/** チェーンに入れる規則。ネームサーバーの 53 番だけ許し、egress.ts が拒む宛先をすべて拒む */
export function firewallRules(nameservers: readonly string[]): FirewallRule[] {
  const rules: FirewallRule[] = [];
  for (const ns of nameservers) {
    const family = net.isIP(ns);
    if (family !== 4 && family !== 6) continue;
    for (const proto of ["udp", "tcp"]) {
      rules.push({ family, args: ["-A", CHAIN, "-p", proto, "-m", "conntrack", "--ctorigdst", ns, "--ctorigdstport", "53", "-j", "ACCEPT"] });
    }
  }
  for (const [address, prefix] of BLOCKED_IPV4) rules.push({ family: 4, args: ["-A", CHAIN, "-d", `${address}/${prefix}`, "-j", "REJECT"] });
  const v6 = [...BLOCKED_IPV6.map(([a, p]) => `${a}/${p}`), ...BLOCKED_IPV4.flatMap(([a, p]) => embedded(a, p))];
  for (const subnet of v6) rules.push({ family: 6, args: ["-A", CHAIN, "-d", subnet, "-j", "REJECT"] });
  return rules;
}

/** resolv.conf の nameserver 行（ゾーン ID は iptables が受け付けないので外す） */
export function parseResolvConf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*nameserver\s+(\S+)/);
    if (!m) continue;
    const address = m[1].split("%")[0];
    if (net.isIP(address) && !out.includes(address)) out.push(address);
  }
  return out;
}

const run: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000 }, (err, _stdout, stderr) => {
      resolve({ ok: !err, error: (String(stderr ?? "").trim() || err?.message || "").split("\n")[0] });
    });
  });

function readOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** IPv6 のアドレスを 1 つでも持っているか（Docker の既定では IPv6 が無効で、ip6tables が使えないことがある） */
const hasIpv6 = () => readOrEmpty("/proc/net/if_inet6").trim() !== "";

async function pickTool(exec: Exec, family: 4 | 6): Promise<{ tool: string | null; error: string }> {
  let error = "";
  for (const tool of TOOLS[family]) {
    const r = await exec(tool, [...WAIT, "-S", "OUTPUT"]);
    if (r.ok) return { tool, error: "" };
    error = error || r.error;
  }
  return { tool: null, error };
}

/** チェーンを作り直して規則を入れ、OUTPUT の先頭から飛ばす。起動のたびに呼んでも重ならない */
async function install(exec: Exec, tool: string, rules: string[][]): Promise<string | null> {
  const must = async (args: string[]) => {
    const r = await exec(tool, [...WAIT, ...args]);
    return r.ok ? null : `${tool} ${args.join(" ")}: ${r.error}`;
  };
  await exec(tool, [...WAIT, "-N", CHAIN]);
  const steps = [["-F", CHAIN], ...rules];
  for (const args of steps) {
    const err = await must(args);
    if (err) return err;
  }
  for (let i = 0; i < 16; i++) if (!(await exec(tool, [...WAIT, ...DELETE_JUMP])).ok) break;
  return must(INSERT_JUMP);
}

export async function applyEgressFirewall(options: FirewallOptions = {}): Promise<FirewallStatus> {
  if (process.platform !== "linux") return { active: false, reason: "Linux でない" };
  if (!isRoot()) return { active: false, reason: "root でない" };
  const exec = options.exec ?? run;
  const nameservers = parseResolvConf(readOrEmpty(options.resolvConf ?? "/etc/resolv.conf"));
  const rules = firewallRules(nameservers);
  const families: (4 | 6)[] = (options.ipv6 ?? hasIpv6()) ? [4, 6] : [4];
  const tools: string[] = [];
  for (const family of families) {
    const picked = await pickTool(exec, family);
    if (!picked.tool) return { active: false, reason: `${TOOLS[family][0]} を使えません（${picked.error}）` };
    const error = await install(
      exec,
      picked.tool,
      rules.filter((r) => r.family === family).map((r) => r.args),
    );
    if (error) return { active: false, reason: error };
    tools.push(picked.tool);
  }
  return { active: true, tools, nameservers };
}

/** 入れた規則とチェーンを消す（止まるときとテストの後片付け） */
export async function removeEgressFirewall(options: FirewallOptions = {}): Promise<void> {
  if (process.platform !== "linux" || !isRoot()) return;
  const exec = options.exec ?? run;
  for (const family of [4, 6] as const) {
    const { tool } = await pickTool(exec, family);
    if (!tool) continue;
    for (let i = 0; i < 16; i++) if (!(await exec(tool, [...WAIT, ...DELETE_JUMP])).ok) break;
    await exec(tool, [...WAIT, "-F", CHAIN]);
    await exec(tool, [...WAIT, "-X", CHAIN]);
  }
}
