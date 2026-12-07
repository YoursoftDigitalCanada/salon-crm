// The receipt PDF's layout runs in a worker thread (receipt-pdf.worker.mjs). Its own file, apart from ReceiptService,
// so WhatsApp's template manager can render the sample bill without importing the sales services (an import cycle:
// appointments → messaging → WhatsApp templates → sales → payments → appointments).
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import type { ReceiptDoc } from "./receipt";

/** One long-lived worker thread lays out the PDFs (receipt-pdf.worker.mjs); it is restarted if it ever dies. */
@Injectable()
export class ReceiptPdf implements OnModuleDestroy {
  private readonly log = new Logger("ReceiptPdf");
  private worker: Worker | null = null;
  private seq = 0;
  private readonly waiting = new Map<number, { ok: (b: Buffer) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();

  private start(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(join(__dirname, "receipt-pdf.worker.mjs"));
    w.unref();
    w.on("message", (m: { id: number; pdf?: Uint8Array; error?: string }) => {
      const job = this.waiting.get(m.id);
      if (!job) return;
      this.waiting.delete(m.id);
      clearTimeout(job.timer);
      if (m.pdf) job.ok(Buffer.from(m.pdf));
      else job.fail(new Error(m.error ?? "receipt PDF failed"));
    });
    const down = (why: string) => {
      if (this.worker !== w) return;
      this.worker = null;
      this.log.error(`PDF worker stopped: ${why}`);
      for (const [id, job] of this.waiting) {
        clearTimeout(job.timer);
        job.fail(new Error(`PDF worker stopped: ${why}`));
        this.waiting.delete(id);
      }
    };
    w.on("error", (e) => down(String(e)));
    w.on("exit", (code) => down(`exit ${code}`));
    this.worker = w;
    return w;
  }

  render(doc: ReceiptDoc): Promise<Buffer> {
    const id = ++this.seq;
    const w = this.start();
    return new Promise<Buffer>((ok, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error("receipt PDF took more than 20 s"));
      }, 20_000);
      timer.unref();
      this.waiting.set(id, { ok, fail, timer });
      w.postMessage({ id, doc });
    });
  }

  async onModuleDestroy() {
    const w = this.worker;
    this.worker = null;
    await w?.terminate();
  }
}
