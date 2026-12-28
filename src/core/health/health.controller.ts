import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { HealthCheck } from '@nestjs/terminus';

import { HealthService } from './health.service';
import { ApiRateLimitResponse } from '@/core/http/openapi';
import { Public } from '@/modules/rbac/rbac.decorators';

@Controller('health')
@ApiTags('Health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  @Public()
  // Also documents the 200 and 503 bodies when `@nestjs/swagger` is installed.
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness check',
    description:
      '200 when ready; 503 until the RBAC policy snapshot is loaded or ' +
      'while a module with user data has no registered eraser.',
  })
  @ApiRateLimitResponse()
  check() {
    return this.healthService.checkHealth();
  }
}
