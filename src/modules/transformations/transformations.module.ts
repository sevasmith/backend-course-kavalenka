import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ErasureModule } from '@/core/erasure/erasure.module';

import { TransformationAuditLogger } from './transformation-audit.logger';
import { Transformation } from './transformation.entity';
import { TransformationRunner } from './transformation-runner';
import { TransformationPendingArea } from './transformation-pending-area';
import { TransformationService } from './transformation.service';
import { TransformationTempArea } from './transformation-temp-area';
import { TransformationsEraser } from './transformations.eraser';
import { TransformerRegistry } from './transformer.registry';

/**
 * The transformation core (2.0). The text (2.1) and image (2.2) modules
 * import it and register their transformers in the shared registry. Nest
 * creates one instance of a module, so all importers share the registry.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Transformation]), ErasureModule],
  providers: [
    TransformerRegistry,
    TransformationTempArea,
    TransformationPendingArea,
    TransformationRunner,
    TransformationAuditLogger,
    TransformationService,
    TransformationsEraser,
  ],
  exports: [TransformerRegistry, TransformationService],
})
export class TransformationsModule {}
