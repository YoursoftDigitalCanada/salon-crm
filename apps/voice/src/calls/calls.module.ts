// Wires incoming calls into the voice service: the webhooks, the one-time stream tokens in Redis, and the media
// streams on the same HTTP server (review log #74, step 3), and the dashboard's browser test calls beside them (step 6).
import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import type { Server } from "node:http";
import { attachBrowserTestCalls } from "../telephony/browser-test";
import { attachMediaStreams } from "../telephony/media-streams";
import { INCOMING_CALLS } from "./incoming-call.controller";
import type { IncomingCalls } from "./incoming-calls";

export const VOICE_PUBLIC_URL = Symbol("VOICE_PUBLIC_URL");
export const CALLS_CLOSE = Symbol("CALLS_CLOSE");
/** The browser test call's settings: the dashboard's origins (CORS_ORIGINS) and, in tests, a shorter time limit. */
export const BROWSER_TEST = Symbol("BROWSER_TEST");
export interface BrowserTestSettings {
  allowedOrigins: readonly string[];
  maxDurationMs?: number;
}

@Injectable()
export class MediaStreamsHost implements OnApplicationBootstrap, OnApplicationShutdown {
  private detach?: () => void;
  private detachBrowser?: () => void;

  constructor(
    private readonly http: HttpAdapterHost,
    @Inject(INCOMING_CALLS) private readonly calls: IncomingCalls,
    @Inject(VOICE_PUBLIC_URL) private readonly publicBaseUrl: string,
    @Inject(CALLS_CLOSE) private readonly close: () => Promise<void>,
    @Inject(BROWSER_TEST) private readonly browser: BrowserTestSettings,
  ) {}

  onApplicationBootstrap() {
    const server = this.http.httpAdapter.getHttpServer() as Server;
    this.detach = attachMediaStreams(server, { publicBaseUrl: this.publicBaseUrl, session: (provider, token) => this.calls.session(provider, token) });
    this.detachBrowser = attachBrowserTestCalls(server, { ...this.browser, session: (token) => this.calls.browserSession(token) });
  }

  async onApplicationShutdown() {
    this.detach?.();
    this.detachBrowser?.();
    await this.close();
  }
}
