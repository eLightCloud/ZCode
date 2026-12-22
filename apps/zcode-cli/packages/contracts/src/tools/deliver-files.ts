import { z } from "zod";
import { nativeDeliverFilesOutputSchema } from "@zcode/shared";
import { toToolJsonSchema } from "./json-schema.js";

export const DELIVER_FILES_TOOL_NAME = "DeliverFiles";
export const DeliverFilesInputSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(4096),
            requestPublicLink: z
              .literal(true)
              .optional()
              .describe(
                "Request anonymous publication by the host application only when explicitly authorized for this file.",
              ),
            previous: z
              .object({ id: z.string().uuid(), version: z.number().int().positive() })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export const DeliverFilesOutputSchema = nativeDeliverFilesOutputSchema;
export const DeliverFilesInputJsonSchema = toToolJsonSchema(DeliverFilesInputSchema);
export const DeliverFilesOutputJsonSchema = toToolJsonSchema(DeliverFilesOutputSchema);

export const deliverFilesToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("deliver_files"),
    result: DeliverFilesOutputSchema,
  })
  .strict();
