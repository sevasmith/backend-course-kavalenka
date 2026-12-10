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
 * is the text part of `POST /api/convert`, served by
 * `TextTransformationsController` (the formats list comes in task 12).
 */
@Module({
  imports: [TransformationsModule],
  controllers: [TextTransformationsController],
  providers: [TextTransformersRegistrar, TextTransformationOperation],
})
export class TextTransformationsModule {}
