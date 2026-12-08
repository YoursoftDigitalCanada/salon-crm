// Phase 13: the worker's settings for the voice jobs.
import { readWorkerEnv } from "../src/env";

const base = { DATABASE_URL: "postgresql://u@localhost/db", REDIS_URL: "redis://localhost:6379" };

describe("readWorkerEnv", () => {
  it("defaults: stand-ins outside production, 2 lines per salon, the agent's machine detection", () => {
    expect(readWorkerEnv(base)).toMatchObject({ CHANNELS_MODE: "fake", AI_MODE: "fake", VOICE_TENANT_CONCURRENCY: 2, QUEUE_PREFIX: "salon", TWILIO_MACHINE_DETECTION: "DetectMessageEnd", TWILIO_MACHINE_DETECTION_TIMEOUT: 30, VOICE_PUBLIC_URL: "http://localhost:4100" });
  });
  it("live in production, and refuses the stand-ins there", () => {
    expect(readWorkerEnv({ ...base, NODE_ENV: "production" })).toMatchObject({ CHANNELS_MODE: "live", AI_MODE: "live" });
    expect(() => readWorkerEnv({ ...base, NODE_ENV: "production", CHANNELS_MODE: "fake" })).toThrow(/CHANNELS_MODE=fake/);
    expect(() => readWorkerEnv({ ...base, NODE_ENV: "production", AI_MODE: "fake" })).toThrow(/AI_MODE=fake/);
  });
  it("keeps concurrency to 1–5 lines", () => {
    expect(readWorkerEnv({ ...base, VOICE_TENANT_CONCURRENCY: "5" }).VOICE_TENANT_CONCURRENCY).toBe(5);
    expect(() => readWorkerEnv({ ...base, VOICE_TENANT_CONCURRENCY: "6" })).toThrow(/VOICE_TENANT_CONCURRENCY/);
    expect(() => readWorkerEnv({ ...base, VOICE_TENANT_CONCURRENCY: "0" })).toThrow(/VOICE_TENANT_CONCURRENCY/);
  });
});
