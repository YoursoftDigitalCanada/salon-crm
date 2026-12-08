import { Controller, Get, Global, Inject, Module, NotFoundException, Req, Res } from "@nestjs/common";
import { Public } from "@salon/server-kit";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { IMAGE_TYPES, type ImageExt } from "./image";
import { LocalStorageProvider } from "./local-storage.provider";
import { S3StorageProvider } from "./s3-storage.provider";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "./storage.provider";

/**
 * Serves LocalStorageProvider files (dev, tests, and any install without object storage). With S3 storage the public bucket's URL serves them
 * and this route is a 404. Only image types we accept are served, always with their own Content-Type and nosniff.
 */
@Controller("files")
export class FilesController {
  constructor(@Inject(STORAGE) private readonly storage: StorageProvider) {}

  @Public()
  @Get("*")
  async get(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const key = (req.params as { "*"?: string })["*"] ?? "";
    const ext = key.slice(key.lastIndexOf(".") + 1) as ImageExt;
    // Private files (client photos, documents) never come out of this public route.
    if (!(this.storage instanceof LocalStorageProvider) || !(ext in IMAGE_TYPES) || key.startsWith(PRIVATE_PREFIX)) throw new NotFoundException({ code: "NOT_FOUND", message: "No such file" });
    let body: Buffer | null = null;
    try {
      body = await this.storage.read(key);
    } catch {
      body = null; // an unsafe key
    }
    if (!body) throw new NotFoundException({ code: "NOT_FOUND", message: "No such file" });
    return reply
      .header("content-type", IMAGE_TYPES[ext])
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "cross-origin")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cache-control", "public, max-age=31536000, immutable")
      .send(body);
  }
}

@Global()
@Module({
  providers: [
    {
      provide: STORAGE,
      inject: [ENV],
      useFactory: (env: Env): StorageProvider => (env.STORAGE_DRIVER !== "local" ? new S3StorageProvider(env) : new LocalStorageProvider(env)),
    },
  ],
  controllers: [FilesController],
  exports: [STORAGE],
})
export class StorageModule {}
