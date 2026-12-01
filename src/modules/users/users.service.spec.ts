import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { User } from './user.entity';
import { UsersReadUnavailableError } from './users-read-audit';
import { UsersService } from './users.service';
import { UserStatus } from './user.types';

describe('UsersService', () => {
  let service: UsersService;
  let repository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };

  const data = {
    email: 'user@example.com',
    passwordHash: 'hash',
    status: UserStatus.ACTIVE,
  };

  beforeEach(async () => {
    repository = {
      create: jest.fn((input: unknown) => input),
      save: jest.fn(),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: getRepositoryToken(User), useValue: repository },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('throws ConflictException on a unique violation', async () => {
    const driverError = Object.assign(new Error('duplicate key'), {
      code: '23505',
    });
    repository.save.mockRejectedValue(
      new QueryFailedError('INSERT ...', [], driverError),
    );

    await expect(service.createUser(data)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rethrows other errors unchanged', async () => {
    const error = new Error('connection lost');
    repository.save.mockRejectedValue(error);

    await expect(service.createUser(data)).rejects.toBe(error);
  });

  it('finds a user by email without locking', async () => {
    await service.findByEmail('user@example.com');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { email: 'user@example.com' },
    });
  });

  it('finds a user by id and locks the row without blocking FK checks', async () => {
    await service.findByIdForUpdate('user-id');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: 'user-id' },
      lock: { mode: 'for_no_key_update' },
    });
  });

  it('reads only id and status by id, without a lock', async () => {
    await service.findStatusById('user-id');

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: 'user-id' },
      select: { id: true, status: true },
    });
  });

  it('updates only the status', async () => {
    await service.updateStatus('user-id', UserStatus.ACTIVE);

    expect(repository.update).toHaveBeenCalledWith('user-id', {
      status: UserStatus.ACTIVE,
    });
  });

  describe('1.4 reads by id', () => {
    const id = '0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10';

    it('reads only the safe profile columns', async () => {
      await service.findProfileById(id);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        select: {
          id: true,
          email: true,
          displayName: true,
          photoKey: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    });

    it('reads only id, status and photo key for the photo', async () => {
      await service.findPhotoRefById(id);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id },
        select: { id: true, status: true, photoKey: true },
      });
    });

    it.each([
      ['profile', (value: string) => service.findProfileById(value)],
      ['photo', (value: string) => service.findPhotoRefById(value)],
    ])(
      'returns null for a non-UUID id without a query (%s)',
      async (_name, read) => {
        await expect(read('abc')).resolves.toBeNull();

        expect(repository.findOne).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['profile', (value: string) => service.findProfileById(value)],
      ['photo', (value: string) => service.findPhotoRefById(value)],
    ])('turns a database failure into 503 (%s)', async (_name, read) => {
      repository.findOne.mockRejectedValue(new Error('connection lost'));

      const error: unknown = await read(id).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as ServiceUnavailableException).getResponse()).toEqual(
        expect.objectContaining({ code: 'service_unavailable' }),
      );
      // The audit line says which dependency failed.
      expect((error as UsersReadUnavailableError).reason).toBe('database');
    });
  });
});
