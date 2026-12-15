import { Module } from '@nestjs/common';

import { TransformationsModule } from '../transformations.module';
import { TextTransformationOperation } from './text-transformation.operation';
import { TextTransformationsController } from './text-transformations.controller';
import { TextTransformersRegistrar } from './text-transformers.registrar';

/**
 * Text format transformation (2.1): CSV, JSON, XML and YAML.
 *
 * Imports the transformation core (2.0) for its shared `TransformerRegistry`
 * and registers the 12 text directions in it. `TextTransformationOperation`
 * is the text part of `POST /api/convert`; `TextTransformationsController`
 * serves it and `GET /api/convert/formats`.
 */
@Module({
  imports: [TransformationsModule],
  controllers: [TextTransformationsController],
  providers: [TextTransformersRegistrar, TextTransformationOperation],
})
export class TextTransformationsModule {}
