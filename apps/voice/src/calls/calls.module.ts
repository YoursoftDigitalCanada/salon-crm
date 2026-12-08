// Wires incoming calls into the voice service: the webhooks, the one-time stream tokens in Redis, and the media
// streams on the same HTTP server (review log #74, step 3).
import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import type { Server } from "node:http";
import { attachMediaStreams } from "../telephony/media-streams";
import { INCOMING_CALLS } from "./incoming-call.controller";
import type { IncomingCalls } from "./incoming-calls";

export const VOICE_PUBLIC_URL = Symbol("VOICE_PUBLIC_URL");
export const CALLS_CLOSE = Symbol("CALLS_CLOSE");

@Injectable()
export class MediaStreamsHost implements OnApplicationBootstrap, OnApplicationShutdown {
  private detach?: () => void;

  constructor(
    private readonly http: HttpAdapterHost,
    @Inject(INCOMING_CALLS) private readonly calls: IncomingCalls,
    @Inject(VOICE_PUBLIC_URL) private readonly publicBaseUrl: string,
    @Inject(CALLS_CLOSE) private readonly close: () => Promise<void>,
  ) {}

  onApplicationBootstrap() {
    const server = this.http.httpAdapter.getHttpServer() as Server;
    this.detach = attachMediaStreams(server, { publicBaseUrl: this.publicBaseUrl, session: (provider, token) => this.calls.session(provider, token) });
  }

  async onApplicationShutdown() {
    this.detach?.();
    await this.close();
  }
}
