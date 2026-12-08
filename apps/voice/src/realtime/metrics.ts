// Per-turn timings of the voice service (Phase 17, owner's decision 6): Prometheus histograms on the process registry
// that server-kit serves at GET /api/v1/metrics (Dev B's prom-client setup), so the live 50-call soak and production can
// read them instead of measuring recordings. Labelled by the call's language only (en-CA, fr-CA, en-IN, hi-IN…): a
// bounded set, and nothing about the caller.
import { metricsHistogram } from "@salon/server-kit";

/** Seconds; from 50 ms to 5 s, around the agent repo's targets (p95 endpoint → response < 300 ms, perceived < 700 ms). */
const BUCKETS = [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1, 1.5, 2, 3, 5];

/** From the session being asked for to the greeting's first audio sent to the caller. */
export const firstAudioSeconds = () =>
  metricsHistogram({ name: "voice_time_to_first_audio_seconds", help: "Time from the call's start to the greeting's first audio sent to the caller", labelNames: ["language"], buckets: BUCKETS });

/** From the caller stopping speaking (the model's VAD) to the answer's first audio sent to the caller. */
export const turnLatencySeconds = () =>
  metricsHistogram({ name: "voice_turn_latency_seconds", help: "Time from the caller's end of speech to the agent's first answer audio sent to the caller", labelNames: ["language"], buckets: BUCKETS });
