import { Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { DEFAULT_ROLE_NAME } from '@/modules/rbac/rbac-default-role.service';
import { Role } from '@/modules/rbac/role.entity';

/**
 * Readiness check of the transformations module (theory 2.0): "if there is
 * no `user` role, the module does not pass readiness". Without it new users
 * get no role on activation, so nobody but an admin could convert files.
 *
 * It checks only that the role exists, not its grants: an admin may remove
 * a grant on purpose, and that must not take the app out of service.
 *
 * One small indexed query per probe (`roles.name` is unique), so a role
 * created later makes the app ready again without a restart.
 */
@Injectable()
export class TransformationsUserRoleHealthIndicator {
  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    @InjectRepository(Role)
    private readonly rolesRepository: Repository<Role>,
  ) {}

  async isHealthy(key = 'transformationsUserRole') {
    const indicator = this.healthIndicatorService.check(key);

    try {
      const exists = await this.rolesRepository.existsBy({
        name: DEFAULT_ROLE_NAME,
      });
      if (exists) {
        return indicator.up();
      }
    } catch {
      // A DB error: also not ready. Falls through to the same response.
    }
    // The endpoint is public: no role names or DB details in the response.
    return indicator.down({ message: 'Transformations are not ready' });
  }
}
