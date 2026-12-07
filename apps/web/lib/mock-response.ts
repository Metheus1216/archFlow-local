import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ApiResponseSchema,
  ERROR_CODES,
  type FieldError,
} from "@arch-flow/shared";
import { MOCK_API_ENABLED } from "./api-mode";

export const MOCK_ENABLED = MOCK_API_ENABLED;

export const mockOk = <T>(
  schema: z.ZodType<T>,
  data: T,
  status = 200,
  traceId: string = crypto.randomUUID(),
): NextResponse => {
  const envelope = ApiResponseSchema(schema).parse({
    code: ERROR_CODES.OK,
    message: "success",
    data,
    traceId,
  });

  return NextResponse.json(envelope, { status, headers: { "Cache-Control": "no-store" } });
};

export const mockError = (
  status: number,
  code: string,
  message: string,
  errors?: FieldError[],
): NextResponse =>
  NextResponse.json(
    {
      code,
      message,
      data: null,
      errors,
      traceId: crypto.randomUUID(),
    },
    { status, headers: { "Cache-Control": "no-store" } },
  );

export const mockDisabled = (): NextResponse =>
  mockError(
    404,
    ERROR_CODES.BAD_REQUEST,
    "当前工作台未启用 Mock API。",
  );

/** 删除成功：契约规定返回 204 No Content，仅通过响应头暴露 traceId。 */
export const mockNoContent = (): NextResponse =>
  new NextResponse(null, {
    status: 204,
    headers: { "X-Trace-Id": crypto.randomUUID(), "Cache-Control": "no-store" },
  });

export const toFieldErrors = (error: z.ZodError): FieldError[] =>
  error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join(".") : "body",
    code: ERROR_CODES.VALIDATION_FAILED,
    message: issue.message,
  }));
