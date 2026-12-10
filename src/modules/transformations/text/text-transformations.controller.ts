import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import { TransformationService } from '../transformation.service';
import { TransformationType } from '../transformation.types';
import {
  type TransformationDirection,
  TransformerRegistry,
} from '../transformer.registry';
import { TextTransformationOperation } from './text-transformation.operation';

/**
 * Text format transformation endpoints (2.1 §1.3).
 *
 * The security chain is the global guards from `AppModule`, in this order:
 * 1. `AccessCheckGuard`: a valid access token of an `active` user, or 401;
 * 2. `CsrfGuard`: a `POST` needs the CSRF check, or 403 `csrf_rejected`;
 * 3. `RbacGuard`: `transformations@convert`, or 403 `permission_denied`.
 *
 * They all run before the handler, and the multipart body is read only
 * inside it (by the common service), so a refused request is never parsed
 * (§1.3.1 step 2: 403 before parsing the file).
 *
 * `GET /convert/formats` has the same chain; as a `GET` it changes nothing,
 * so `CsrfGuard` lets it through.
 */
@Controller('convert')
export class TextTransformationsController {
  constructor(
    private readonly transformations: TransformationService,
    private readonly operation: TextTransformationOperation,
    private readonly registry: TransformerRegistry,
  ) {}

  /**
   * The supported text directions (§1.3.3), one entry per source format
   * with its targets.
   *
   * Built from the registry on every call, not written by hand, so the list
   * always shows exactly what `POST /convert` can run: a direction added or
   * removed in `text-transformers.ts` shows up here without another change.
   */
  @Get('formats')
  @RequirePermission('transformations', 'convert')
  @ApiOperation({ summary: 'List the supported text conversion directions' })
  formats(): TextFormatsEntry[] {
    return toFormatsList(this.registry.list(TransformationType.FILE));
  }

  /**
   * Converts one CSV, JSON, XML or YAML file into another of the four
   * (§1.3.1). The common flow (2.0) reads the upload, runs the transformer,
   * records the attempt and only then returns the result.
   *
   * The headers are set only on success, through `StreamableFile`, not
   * `@Header()`: Nest sets those before the handler runs, so a 400 or 413
   * JSON error would go out as `text/csv`.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('transformations', 'convert')
  @ApiOperation({
    summary: 'Convert a text file between CSV, JSON, XML and YAML',
  })
  async convert(
    @ActorUserId() userId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const result = await this.transformations.transform(
      request,
      userId,
      this.operation,
    );

    reply
      // The browser must not guess another type (e.g. HTML) from the bytes.
      .header('X-Content-Type-Options', 'nosniff')
      // The result is the user's own data: no cache may keep a copy.
      .header('Cache-Control', 'no-store');

    // The file name is fixed by the server, never the client's original
    // name, so it can't carry a path or break the header.
    return new StreamableFile(result.file, {
      type: result.contentType,
      disposition: `attachment; filename="converted.${result.extension}"`,
      length: result.size,
    });
  }
}

/** One source format and the formats it converts to (§1.3.3). */
export interface TextFormatsEntry {
  source: string;
  target: string[];
}

/**
 * Groups the directions by source. Sources and targets are sorted, so the
 * answer doesn't depend on registration order and matches §1.3.3:
 * `[{ source: 'csv', target: ['json', 'xml', 'yaml'] }, …]`.
 */
export function toFormatsList(
  directions: readonly TransformationDirection[],
): TextFormatsEntry[] {
  const targetsBySource = new Map<string, string[]>();
  for (const { source, target } of directions) {
    const targets = targetsBySource.get(source) ?? [];
    targets.push(target);
    targetsBySource.set(source, targets);
  }
  return [...targetsBySource.keys()].sort().map((source) => ({
    source,
    target: (targetsBySource.get(source) ?? []).sort(),
  }));
}
