import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DocumentsController } from "./documents.controller";
import { DocumentsService } from "./documents.service";
import { LocalDiskStorageAdapter } from "./adapters/local-disk-storage.adapter";
import { S3StorageAdapter, s3ConfigFromEnv } from "./adapters/s3-storage.adapter";
import { MockOcrAdapter } from "./adapters/mock-ocr.adapter";
import { TesseractOcrAdapter } from "./adapters/tesseract-ocr.adapter";
import { OCR_ADAPTER, ocrAdapterFactory } from "./adapters/ocr-adapter.factory";
import { DocumentOcrHandler } from "./document-ocr.handler";
import { DocumentEntityService } from "./document-entity.service";
import { DocumentReconciliationService } from "./document-reconciliation.service";
import { AiModule } from "../ai/ai.module";
import { CopilotIngestionModule } from "../ai/copilot-ingestion/copilot-ingestion.module";

@Module({
  // AiModule import: required so DocumentOcrHandler can inject AiQueueService, the
  // same shared, generic job-queue infrastructure the AI layer's own health self-test
  // and RAG indexing already register handlers with (AiModule's own doc comment
  // explicitly invites this: "Every future ... module is expected to import AiModule
  // and depend on ... AiQueueService"). No file under apps/api/src/ai is modified to
  // support this — purely a DI wiring addition on the Documents side, the same
  // pattern already used for Property -> Loans and Insurance -> Income.
  // CopilotIngestionModule import: NEW, required so DocumentOcrHandler can inject
  // CopilotIngestionService for the Document -> Copilot Ingestion bridge (audit item
  // #6). CopilotIngestionModule doesn't import DocumentsModule (confirmed, no
  // circular dependency) — the two feature modules were previously architecturally
  // unaware of each other, exactly the gap this bridge closes.
  imports: [AiModule, CopilotIngestionModule],
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    DocumentEntityService,
    DocumentReconciliationService,
    // Storage backend. The injection token stays LocalDiskStorageAdapter so no consumer changes:
    // DOCUMENT_STORAGE=s3 (+ S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY,
    // optional S3_REGION / S3_PREFIX) switches to S3-compatible object storage; anything else keeps
    // the local disk exactly as before.
    {
      provide: LocalDiskStorageAdapter,
      useFactory: () => {
        if ((process.env.DOCUMENT_STORAGE ?? "").toLowerCase() === "s3") {
          const cfg = s3ConfigFromEnv();
          if (cfg) return new S3StorageAdapter(cfg);
          // eslint-disable-next-line no-console
          console.warn("DOCUMENT_STORAGE=s3 but S3_* settings are incomplete — using local disk storage.");
        }
        return new LocalDiskStorageAdapter();
      },
    },
    MockOcrAdapter,
    TesseractOcrAdapter,
    // NEW — actually performs OCR asynchronously; see its own doc comment.
    DocumentOcrHandler,
    {
      provide: OCR_ADAPTER,
      useFactory: ocrAdapterFactory,
      inject: [ConfigService, TesseractOcrAdapter, MockOcrAdapter],
    },
  ],
  exports: [DocumentsService, DocumentEntityService, DocumentReconciliationService],
})
export class DocumentsModule {}
