// The voice service's settings (src/env.ts): a production server must say where phone providers and browsers reach it,
// and an empty AI_MODE (as compose passes an unset variable) means "the default", not a crash.
import { EnvError } from "@salon/server-kit";
import { readEnv } from "../src/env";

const base = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379" };

describe("voice settings", () => {
  it("defaults the public URL to localhost outside production", () => {
    expect(readEnv(base).VOICE_PUBLIC_URL).toBe("http://localhost:4100");
    expect(readEnv({ ...base, VOICE_PUBLIC_URL: "" }).VOICE_PUBLIC_URL).toBe("http://localhost:4100");
  });

  it("refuses to start in production unless the public URL is set", () => {
    const prod = { ...base, NODE_ENV: "production" };
    expect(() => readEnv(prod)).toThrow(EnvError);
    expect(() => readEnv({ ...prod, VOICE_PUBLIC_URL: "" })).toThrow(EnvError);
    expect(readEnv({ ...prod, VOICE_PUBLIC_URL: "https://voice.salon.test" }).VOICE_PUBLIC_URL).toBe("https://voice.salon.test");
    // The local compose stack (infra/docker-compose.yml) runs the production build behind Caddy on :8100.
    expect(readEnv({ ...prod, VOICE_PUBLIC_URL: "http://localhost:8100" }).VOICE_PUBLIC_URL).toBe("http://localhost:8100");
  });

  it("reads an empty AI_MODE as unset", () => {
    expect(readEnv({ ...base, AI_MODE: "" }).AI_MODE).toBeUndefined();
    expect(readEnv({ ...base, AI_MODE: "live" }).AI_MODE).toBe("live");
    expect(() => readEnv({ ...base, AI_MODE: "maybe" })).toThrow(EnvError);
  });
});
