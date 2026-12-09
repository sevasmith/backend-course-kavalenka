import { Module } from '@nestjs/common';

import { TransformationRunner } from './transformation-runner';
import { TransformationTempArea } from './transformation-temp-area';
import { TransformerRegistry } from './transformer.registry';

/**
 * The transformation core (2.0). The text (2.1) and image (2.2) modules
 * import it and register their transformers in the shared registry. Nest
 * creates one instance of a module, so all importers share the registry.
 */
@Module({
  providers: [
    TransformerRegistry,
    TransformationTempArea,
    TransformationRunner,
  ],
  exports: [TransformerRegistry, TransformationTempArea, TransformationRunner],
})
export class TransformationsModule {}
