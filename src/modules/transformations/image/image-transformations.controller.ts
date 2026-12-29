import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ActorUserId, RequirePermission } from '@/modules/rbac/rbac.decorators';
import { TransformationService } from '../transformation.service';
import { TransformationType } from '../transformation.types';
import { transformedFileResponse } from '../transformed-file-response';
import {
  type TransformationFormats,
  TransformerRegistry,
} from '../transformer.registry';
import { ImageTransformationOperation } from './image-transformation.operation';
import {
  ApiConvertImageDocs,
  ApiImageFormatsDocs,
} from './image-transformations-api-docs';

/**
 * Image transformation endpoints (2.2 §1.3).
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
 * `GET /api/images/convert/formats` has the same chain; as a `GET` it changes
 * nothing, so `CsrfGuard` lets it through.
 */
@Controller('api/images/convert')
export class ImageTransformationsController {
  constructor(
    private readonly transformations: TransformationService,
    private readonly operation: ImageTransformationOperation,
    private readonly registry: TransformerRegistry,
  ) {}

  /**
   * The supported image directions (§1.3.4), one entry per source format
   * with its targets.
   *
   * Built from the registry on every call, so the list always shows exactly
   * what `POST /api/images/convert` can run.
   */
  @Get('formats')
  @RequirePermission('transformations', 'convert')
  @ApiImageFormatsDocs()
  formats(): TransformationFormats[] {
    return this.registry.formats(TransformationType.IMAGE);
  }

  /**
   * Converts one PNG, JPEG or SVG file into PNG or JPEG (§1.3.1). The
   * common flow (2.0) reads the upload, runs the transformer, records the
   * attempt and only then returns the result.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('transformations', 'convert')
  @ApiConvertImageDocs()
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
    return transformedFileResponse(reply, result);
  }
}
