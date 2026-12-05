import { describe, expect, it } from "vite-plus/test";
import app from "../src/index";

describe("既有主程式整合", () => {
  it("health 與 hello 可正常使用", async () => {
    expect(await (await app.request("/health", {}, {})).json()).toEqual({ status: "ok" });
    expect(await (await app.request("/api/hello", {}, {})).text()).toBe("Hello World!");
  });
  it.each(["/", "/about", "/faq"])("保留 Vue SSR 路由與 FAQ 導覽 %s", async (path) => {
    const response = await app.request(path, {}, {});
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toMatch(/<!doctype html>/i);
    expect(html).toMatch(
      path === "/faq"
        ? /<a href="\/faq" class="active" aria-current="page">FAQ<\/a>/
        : /<a href="\/faq"[^>]*>FAQ<\/a>/,
    );
  });
});
