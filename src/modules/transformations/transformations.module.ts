import { Module } from '@nestjs/common';

import { TransformationTempArea } from './transformation-temp-area';
import { TransformerRegistry } from './transformer.registry';

/**
 * The transformation core (2.0). The text (2.1) and image (2.2) modules
 * import it and register their transformers in the shared registry. Nest
 * creates one instance of a module, so all importers share the registry.
 */
@Module({
  providers: [TransformerRegistry, TransformationTempArea],
  exports: [TransformerRegistry, TransformationTempArea],
})
export class TransformationsModule {}
