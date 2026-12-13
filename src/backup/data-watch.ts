import { statSync } from "node:fs";
import path from "node:path";
import { siteDataDir } from "../layout.ts";

/**
 * サイトのデータ（KV / R2 の SQLite）のファイルの大きさと更新時刻。Worker の呼び出しの前後で比べて、書き込みがあったかを見る。
 * 書き込みは子プロセスが直接 SQLite に行うので、本体はこれで気づく（子からの知らせを増やさない）。-shm は読むだけでも変わるので見ない
 */
export function siteDataSignature(siteDir: string): string {
  const db = path.join(siteDataDir(siteDir), "data.sqlite");
  return [db, `${db}-wal`]
    .map((file) => {
      try {
        const s = statSync(file);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}
