// 通过 Vite SSR 模块加载器运行冒烟测试（支持无扩展名 TS 导入与 worker 别名）
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const vite = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "error" });
try {
  await vite.ssrLoadModule(join(here, "smoke.ts").replace(/\\/g, "/"));
} catch (err) {
  console.error(err);
  process.exit(1);
} finally {
  await vite.close();
}
