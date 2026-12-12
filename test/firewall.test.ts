import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCKED_IPV4, BLOCKED_IPV6, isPublicAddress } from "../src/runtime/egress.ts";
import { applyEgressFirewall, CHAIN, type Exec, firewallRules, parseResolvConf, removeEgressFirewall } from "../src/runtime/firewall.ts";
import { FIRST_UID, isRoot, LAST_UID } from "../src/runtime/process.ts";

/**
 * Worker の子プロセスの出口を iptables で制限する規則が、egress.ts（vm の中の制限）と同じ宛先を拒み、
 * 名前解決だけを許し、起動のたびに重ならずに入ること
 */

const dst = (args: string[]) => args[args.indexOf("-d") + 1];

test("egress.ts が拒む IPv4 / IPv6 のサブネットをすべて REJECT し、NAT64 / 6to4 に埋め込んだ IPv4 も拒む", () => {
  const rules = firewallRules([]);
  const rejected = (family: 4 | 6) => rules.filter((r) => r.family === family && r.args.at(-1) === "REJECT").map((r) => dst(r.args));
  assert.deepEqual(
    rejected(4),
    BLOCKED_IPV4.map(([a, p]) => `${a}/${p}`),
  );
  for (const [a, p] of BLOCKED_IPV6) assert.ok(rejected(6).includes(`${a}/${p}`), `${a}/${p}`);
  assert.ok(rejected(6).includes("64:ff9b::7f00:0/104"), "NAT64 の 127.0.0.0/8");
  assert.ok(rejected(6).includes("64:ff9b::a9fe:0/112"), "NAT64 の 169.254.0.0/16");
  assert.ok(rejected(6).includes("2002:c0a8:0::/32"), "6to4 の 192.168.0.0/16");
  assert.ok(rules.every((r) => r.args[0] === "-A" && r.args[1] === CHAIN));
  assert.ok(
    rules.every((r) => r.args.at(-1) !== "ACCEPT"),
    "ネームサーバーがなければ何も許さない",
  );
  // egress.ts と同じ判断になる（代表的なアドレス）
  for (const a of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "fe80::1", "fd00::1"]) assert.equal(isPublicAddress(a), false, a);
});

test("ネームサーバーには 53 番だけを、NAT の前の宛先で許す（Docker の 127.0.0.11 は DNAT される）。許可は拒否より先", () => {
  const rules = firewallRules(["127.0.0.11", "fd00::53", "bad", "8.8.8.8"]);
  const accepts = rules.filter((r) => r.args.at(-1) === "ACCEPT");
  assert.deepEqual(
    accepts.map((r) => [r.family, r.args[r.args.indexOf("-p") + 1], r.args[r.args.indexOf("--ctorigdst") + 1]]),
    [
      [4, "udp", "127.0.0.11"],
      [4, "tcp", "127.0.0.11"],
      [6, "udp", "fd00::53"],
      [6, "tcp", "fd00::53"],
      [4, "udp", "8.8.8.8"],
      [4, "tcp", "8.8.8.8"],
    ],
  );
  for (const r of accepts) assert.equal(r.args[r.args.indexOf("--ctorigdstport") + 1], "53");
  const firstReject = rules.findIndex((r) => r.args.at(-1) === "REJECT");
  assert.ok(accepts.every((a) => rules.indexOf(a) < firstReject));
});

test("resolv.conf の nameserver 行だけを読み、ゾーン ID と重複と不正な値を除く", () => {
  const text = "# comment\nsearch example.com\nnameserver 127.0.0.11\noptions ndots:0\nnameserver fe80::1%eth0\nnameserver 127.0.0.11\nnameserver nope\n";
  assert.deepEqual(parseResolvConf(text), ["127.0.0.11", "fe80::1"]);
  assert.deepEqual(parseResolvConf(""), []);
});

/** iptables の代わり。呼ばれたコマンドを記録し、answer で結果を決める */
function fakeExec(answer: (file: string, args: string[]) => boolean | string) {
  const calls: string[] = [];
  const exec: Exec = async (file, args) => {
    calls.push(`${file} ${args.join(" ")}`);
    const a = answer(file, args);
    return a === true ? { ok: true, error: "" } : { ok: false, error: a === false ? "failed" : a };
  };
  return { calls, exec };
}

const LINUX_ROOT = process.platform === "linux" && isRoot();

test("チェーンを作り直し、古い OUTPUT からの飛び先を全部消してから先頭に入れ直す（再起動で重ならない）", {
  skip: !LINUX_ROOT && "Linux の root でだけ入れる",
}, async () => {
  let deletes = 0;
  const { calls, exec } = fakeExec((file, args) => {
    if (file !== "iptables") return "not found";
    // 古い飛び先が 2 つ残っている
    if (args.includes("-D")) return ++deletes <= 2;
    return true;
  });
  const status = await applyEgressFirewall({ exec, resolvConf: "/dev/null", ipv6: false });
  assert.deepEqual(status, { active: true, tools: ["iptables"], nameservers: [] });
  const owner = `-m owner --uid-owner ${FIRST_UID}-${LAST_UID} -j ${CHAIN}`;
  assert.equal(calls[0], "iptables -w 5 -S OUTPUT");
  assert.equal(calls[1], `iptables -w 5 -N ${CHAIN}`);
  assert.equal(calls[2], `iptables -w 5 -F ${CHAIN}`);
  assert.equal(calls.filter((c) => c.includes(" -A ")).length, BLOCKED_IPV4.length);
  assert.equal(calls.filter((c) => c === `iptables -w 5 -D OUTPUT ${owner}`).length, 3, "消せなくなるまで消す");
  assert.equal(calls.at(-1), `iptables -w 5 -I OUTPUT 1 ${owner}`);
  assert.ok(calls.indexOf(calls.at(-1)!) > calls.findIndex((c) => c.includes(" -A ")), "規則を入れ終えてから飛ばす");
  assert.ok(!calls.some((c) => c.startsWith("ip6tables")), "IPv6 が無効なら ip6tables は触らない");
});

test("iptables が使えなければ、入れずに理由を返す。ip6tables は次の backend も試す", { skip: !LINUX_ROOT && "Linux の root でだけ入れる" }, async () => {
  const missing = fakeExec(() => "spawn iptables ENOENT");
  const status = await applyEgressFirewall({ exec: missing.exec, resolvConf: "/dev/null", ipv6: false });
  assert.deepEqual(status, { active: false, reason: "iptables を使えません（spawn iptables ENOENT）" });

  const noPermission = fakeExec((_file, args) => (args.includes("-S") ? true : "Permission denied (you must be root)"));
  const denied = await applyEgressFirewall({ exec: noPermission.exec, resolvConf: "/dev/null", ipv6: false });
  assert.equal(denied.active, false);
  assert.match((denied as { reason: string }).reason, /^iptables -F KANZUME_EGRESS: Permission denied/);

  const legacy = fakeExec((file) => file === "iptables" || file === "ip6tables-legacy");
  const both = await applyEgressFirewall({ exec: legacy.exec, resolvConf: "/dev/null", ipv6: true });
  assert.deepEqual(both, { active: true, tools: ["iptables", "ip6tables-legacy"], nameservers: [] });
  assert.ok(legacy.calls.includes("ip6tables -w 5 -S OUTPUT") && legacy.calls.includes("ip6tables-nft -w 5 -S OUTPUT"));

  const removed = fakeExec((file) => file === "iptables" || file === "ip6tables");
  await removeEgressFirewall({ exec: removed.exec });
  for (const tool of ["iptables", "ip6tables"]) {
    assert.ok(removed.calls.includes(`${tool} -w 5 -F ${CHAIN}`) && removed.calls.includes(`${tool} -w 5 -X ${CHAIN}`), tool);
  }
});

test("Linux の root でなければ入れない（理由を返すだけで、コマンドは呼ばない）", { skip: LINUX_ROOT && "Linux の root では入れる" }, async () => {
  const { calls, exec } = fakeExec(() => true);
  const status = await applyEgressFirewall({ exec });
  assert.equal(status.active, false);
  assert.deepEqual(calls, []);
});
