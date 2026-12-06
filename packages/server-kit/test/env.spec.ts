import { z } from "zod";
import { baseEnvSchema, EnvError, loadEnv, portSchema } from "../src/env";

const good = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379" };

describe("loadEnv", () => {
  it("parses a valid env and applies defaults", () => {
    const env = loadEnv(baseEnvSchema, good);
    expect(env.NODE_ENV).toBe("development");
    expect(env.CORS_ORIGINS).toEqual([]);
  });

  it("splits and trims CORS origins, dropping empties", () => {
    const env = loadEnv(baseEnvSchema, { ...good, CORS_ORIGINS: " http://a.test , ,http://b.test," });
    expect(env.CORS_ORIGINS).toEqual(["http://a.test", "http://b.test"]);
  });

  it("lists every problem at once", () => {
    let caught: unknown;
    try {
      loadEnv(baseEnvSchema, { NODE_ENV: "staging", DATABASE_URL: "mysql://x", REDIS_URL: "" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EnvError);
    const issues = (caught as EnvError).issues.join("\n");
    expect(issues).toMatch(/NODE_ENV/);
    expect(issues).toMatch(/DATABASE_URL must start with postgres/);
    expect(issues).toMatch(/REDIS_URL/);
  });

  it("rejects missing required variables", () => {
    expect(() => loadEnv(baseEnvSchema, {})).toThrow(EnvError);
  });

  it("accepts rediss:// (TLS) and postgres:// short scheme", () => {
    expect(() => loadEnv(baseEnvSchema, { DATABASE_URL: "postgres://h/db", REDIS_URL: "rediss://h:6380" })).not.toThrow();
  });

  describe("portSchema", () => {
    const s = z.object({ PORT: portSchema(4000) });
    it.each([
      [undefined, 4000],
      ["8080", 8080],
      ["1", 1],
      ["65535", 65535],
    ])("PORT=%s -> %s", (input, expected) => {
      expect(loadEnv(s, input === undefined ? {} : { PORT: input }).PORT).toBe(expected);
    });
    it.each(["0", "65536", "-1", "80.5", "abc"])("rejects PORT=%s", (input) => {
      expect(() => loadEnv(s, { PORT: input })).toThrow(EnvError);
    });
  });
});
