const mongoose = require('mongoose');
const config = require('../../../config');
const logger = require('../../../shared/utils/logger');
const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const {
  buildCaseInsensitivePrefixRegex,
  buildPrefixRegex,
  normalizeSearchTerm,
} = require('../../../shared/utils/search');
const { getRedisClient } = require('../../../config/redis');
const Account = require('../models/account.model');
const AccessAssignment = require('../models/accessAssignment.model');
const Role = require('../models/role.model');
const {
  accessAssignmentStatuses,
  accessScopeTypes,
  accountStatuses,
} = require('../constants/auth.constants');

const PERMISSION_CACHE_TTL_SECONDS = 300;
const MAX_REFRESH_SESSIONS_PER_ACCOUNT = 50;

function getPermissionCacheKey(accountId) {
  return `auth:permissions:${accountId}`;
}

function toObjectId(value) {
  if (value instanceof mongoose.Types.ObjectId) {
    return value;
  }

  return new mongoose.Types.ObjectId(value);
}

function hasAssignmentPermissionOverrideExpression() {
  return {
    $and: [
      { $ne: [{ $type: '$$assignment.overridePermissions' }, 'missing'] },
      { $ne: ['$$assignment.overridePermissions', null] },
    ],
  };
}

function getActiveAssignmentMatch(now) {
  return {
    $and: [
      { $eq: ['$status', accessAssignmentStatuses.ACTIVE] },
      {
        $or: [
          { $eq: [{ $ifNull: ['$validFrom', null] }, null] },
          { $lte: ['$validFrom', now] },
        ],
      },
      {
        $or: [
          { $eq: [{ $ifNull: ['$validUntil', null] }, null] },
          { $gt: ['$validUntil', now] },
        ],
      },
    ],
  };
}

function permissionCodesExpression(permissionIdsExpression) {
  return {
    $map: {
      input: {
        $filter: {
          input: '$permissionDocs',
          as: 'permission',
          cond: {
            $in: ['$$permission._id', permissionIdsExpression],
          },
        },
      },
      as: 'permission',
      in: { $toUpper: '$$permission.code' },
    },
  };
}

function buildAccountProjection({ includePassword = true } = {}) {
  return {
    _id: '$_id',
    email: '$email',
    ...(includePassword ? {
      passwordHash: '$passwordHash',
      passwordSalt: '$passwordSalt',
    } : {}),
    tokenVersion: '$tokenVersion',
    status: '$status',
    mustChangePassword: '$mustChangePassword',
    passwordSetupRequired: {
      $and: [
        { $ne: [{ $ifNull: ['$microsoftId', null] }, null] },
        { $eq: [{ $ifNull: ['$passwordHash', null] }, null] },
      ],
    },
    googleId: '$googleId',
    microsoftId: '$microsoftId',
    authProvider: '$authProvider',
    avatarUrl: '$avatarUrl',
    lastLoginAt: '$lastLoginAt',
    lastLoginIp: '$lastLoginIp',
    createdAt: '$createdAt',
    updatedAt: '$updatedAt',
  };
}

function buildScopedAccessStages() {
  const now = new Date();

  return [
    {
      $lookup: {
        from: 'accessassignments',
        let: { accountId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$accountId', '$$accountId'] },
                  getActiveAssignmentMatch(now),
                ],
              },
            },
          },
        ],
        as: 'accessAssignments',
      },
    },
    ...(process.env.ACTION_RBAC_ENABLED === 'true' ? [
      { $lookup: {
        from: 'scoperegistries', localField: 'accessAssignments.scopeId', foreignField: 'scopeId',
        pipeline: [{ $match: { status: 'active' } }, { $project: { scopeType: 1, scopeId: 1 } }],
        as: 'registeredScopes',
      } },
      { $set: { accessAssignments: { $filter: {
        input: '$accessAssignments', as: 'grant', cond: { $or: [
          { $in: ['$$grant.scopeType', ['global', 'own']] },
          { $anyElementTrue: [{ $map: { input: '$registeredScopes', as: 'registered', in: { $and: [
            { $eq: ['$$registered.scopeType', '$$grant.scopeType'] },
            { $eq: ['$$registered.scopeId', '$$grant.scopeId'] },
          ] } } }] },
        ] },
      } } } },
    ] : []),
    {
      $lookup: {
        from: 'roles',
        localField: 'accessAssignments.roleId',
        foreignField: '_id',
        as: 'roleDocs',
      },
    },
    {
      $lookup: {
        from: 'scopedrolepermissions',
        let: { assignments: '$accessAssignments' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  {
                    $in: [
                      '$roleId',
                      {
                        $map: {
                          input: '$$assignments',
                          as: 'assignment',
                          in: '$$assignment.roleId',
                        },
                      },
                    ],
                  },
                  {
                    $in: [
                      '$scopeId',
                      {
                        $map: {
                          input: '$$assignments',
                          as: 'assignment',
                          in: '$$assignment.scopeId',
                        },
                      },
                    ],
                  },
                  {
                    $in: [
                      '$scopeType',
                      {
                        $map: {
                          input: '$$assignments',
                          as: 'assignment',
                          in: '$$assignment.scopeType',
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
        as: 'scopedRolePermissionDocs',
      },
    },
    {
      $addFields: {
        rolePermissionIds: {
          $reduce: {
            input: { $ifNull: ['$roleDocs.permissions', []] },
            initialValue: [],
            in: { $setUnion: ['$$value', '$$this'] },
          },
        },
        scopedRolePermissionIds: {
          $reduce: {
            input: { $ifNull: ['$scopedRolePermissionDocs.permissions', []] },
            initialValue: [],
            in: { $setUnion: ['$$value', '$$this'] },
          },
        },
        assignmentCustomPermissionIds: {
          $reduce: {
            input: { $ifNull: ['$accessAssignments.customPermissions', []] },
            initialValue: [],
            in: { $setUnion: ['$$value', '$$this'] },
          },
        },
        assignmentOverridePermissionIds: {
          $reduce: {
            input: { $ifNull: ['$accessAssignments.overridePermissions', []] },
            initialValue: [],
            in: { $setUnion: ['$$value', { $ifNull: ['$$this', []] }] },
          },
        },
      },
    },
    {
      $addFields: {
        allPermissionIds: {
          $setUnion: [
            '$rolePermissionIds',
            '$scopedRolePermissionIds',
            '$assignmentCustomPermissionIds',
            '$assignmentOverridePermissionIds',
          ],
        },
      },
    },
    {
      $lookup: {
        from: 'permissions',
        localField: 'allPermissionIds',
        foreignField: '_id',
        as: 'permissionDocs',
      },
    },
    {
      $addFields: {
        scopes: {
          $map: {
            input: '$accessAssignments',
            as: 'assignment',
            in: {
              $let: {
                vars: {
                  role: {
                    $first: {
                      $filter: {
                        input: '$roleDocs',
                        as: 'role',
                        cond: { $eq: ['$$role._id', '$$assignment.roleId'] },
                      },
                    },
                  },
                },
                in: {
                  $let: {
                    vars: {
                      scopedPermissionEntry: {
                        $first: {
                          $filter: {
                            input: { $ifNull: ['$scopedRolePermissionDocs', []] },
                            as: 'scopedPermission',
                            cond: {
                              $and: [
                                { $eq: ['$$scopedPermission.roleId', '$$assignment.roleId'] },
                                { $eq: ['$$scopedPermission.scopeType', '$$assignment.scopeType'] },
                                { $eq: ['$$scopedPermission.scopeId', '$$assignment.scopeId'] },
                              ],
                            },
                          },
                        },
                      },
                    },
                    in: {
                      $let: {
                        vars: {
                          inheritedPermissionIds: {
                            $cond: [
                              { $ne: [{ $ifNull: ['$$scopedPermissionEntry.scopeId', null] }, null] },
                              { $ifNull: ['$$scopedPermissionEntry.permissions', []] },
                              { $ifNull: ['$$role.permissions', []] },
                            ],
                          },
                          hasPermissionOverride: hasAssignmentPermissionOverrideExpression(),
                        },
                        in: {
                          $let: {
                            vars: {
                              effectivePermissionIds: {
                                $cond: [
                                  '$$hasPermissionOverride',
                                  { $ifNull: ['$$assignment.overridePermissions', []] },
                                  {
                                    $setUnion: [
                                      '$$inheritedPermissionIds',
                                      { $ifNull: ['$$assignment.customPermissions', []] },
                                    ],
                                  },
                                ],
                              },
                            },
                            in: {
                              assignmentId: '$$assignment._id',
                              validFrom: '$$assignment.validFrom',
                              validUntil: '$$assignment.validUntil',
                              roleId: '$$assignment.roleId',
                              scopeType: '$$assignment.scopeType',
                              scopeId: '$$assignment.scopeId',
                              customPermissionIds: { $ifNull: ['$$assignment.customPermissions', []] },
                              overridePermissionIds: {
                                $cond: [
                                  '$$hasPermissionOverride',
                                  { $ifNull: ['$$assignment.overridePermissions', []] },
                                  null,
                                ],
                              },
                              inheritedPermissionIds: '$$inheritedPermissionIds',
                              effectivePermissionIds: '$$effectivePermissionIds',
                              isPermissionOverridden: '$$hasPermissionOverride',
                              roles: {
                                $cond: [
                                  { $ifNull: ['$$role.code', false] },
                                  [{ $toUpper: '$$role.code' }],
                                  [],
                                ],
                              },
                              permissions: permissionCodesExpression('$$effectivePermissionIds'),
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      $addFields: {
        globalScopes: {
          $filter: {
            input: '$scopes',
            as: 'scope',
            cond: { $eq: ['$$scope.scopeType', accessScopeTypes.GLOBAL] },
          },
        },
      },
    },
  ];
}

function buildAuthAggregation(matchStage, { includePassword = true, includeSources = false } = {}) {
  return [
    { $match: matchStage },
    ...buildScopedAccessStages(),
    {
      $project: {
        account: buildAccountProjection({ includePassword }),
        scopes: 1,
        ...(includeSources ? {
          'permissionDocs._id': 1,
          'permissionDocs.code': 1,
          'permissionDocs.name': 1,
          'roleDocs._id': 1,
          'roleDocs.name': 1,
        } : {}),
        roles: {
          $reduce: {
            input: '$globalScopes.roles',
            initialValue: [],
            in: { $setUnion: ['$$value', '$$this'] },
          },
        },
        permissions: {
          $reduce: {
            input: '$globalScopes.permissions',
            initialValue: [],
            in: { $setUnion: ['$$value', '$$this'] },
          },
        },
      },
    },
  ];
}

function buildMinimalAuthStateAggregation(accountId) {
  return [
    { $match: { _id: toObjectId(accountId) } },
    {
      $project: {
        account: buildAccountProjection({ includePassword: false }),
      },
    },
  ];
}

function normalizeCachedAuthorization(cachedValue) {
  const parsedValue = JSON.parse(cachedValue);

  if (Array.isArray(parsedValue)) {
    return {
      roles: [],
      permissions: parsedValue,
      scopes: [],
    };
  }

  return {
    roles: Array.isArray(parsedValue.roles) ? parsedValue.roles : [],
    permissions: Array.isArray(parsedValue.permissions) ? parsedValue.permissions : [],
    scopes: Array.isArray(parsedValue.scopes) ? parsedValue.scopes : [],
  };
}

async function readCachedAuthorization(accountId) {
  if (!config.redis.enabled) {
    return null;
  }

  try {
    const redis = getRedisClient();
    const cachedValue = await redis.get(getPermissionCacheKey(accountId));
    return cachedValue ? normalizeCachedAuthorization(cachedValue) : null;
  } catch (error) {
    logger.warn('auth_permission_cache_read_failed', { accountId: String(accountId), error });
    return null;
  }
}

async function writeCachedAuthorization(accountId, authorization) {
  if (!config.redis.enabled) {
    return;
  }

  try {
    const redis = getRedisClient();
    await redis.set(
      getPermissionCacheKey(accountId),
      JSON.stringify({
        roles: authorization.roles || [],
        permissions: authorization.permissions || [],
        scopes: authorization.scopes || [],
      }),
      'EX',
      PERMISSION_CACHE_TTL_SECONDS,
    );
  } catch (error) {
    logger.warn('auth_permission_cache_write_failed', { accountId: String(accountId), error });
  }
}

async function deleteCachedAuthorization(accountId, { strict = false } = {}) {
  if (!config.redis.enabled) {
    return;
  }

  try {
    const redis = getRedisClient();
    await redis.del(getPermissionCacheKey(accountId));
  } catch (error) {
    logger.warn('auth_permission_cache_delete_failed', { accountId: String(accountId), error });
    if (strict) throw error;
  }
}

async function create(accountData, { session } = {}) {
  const accounts = await Account.create([accountData], { session });
  return accounts[0].toObject();
}

async function findByEmail(email, { session } = {}) {
  return Account.findOne({ email }).session(session || null).lean();
}

async function findById(accountId, { session } = {}) {
  return Account.findById(accountId, null, { session }).select('-passwordHash -passwordSalt -sessions').lean();
}

async function findByIdWithPassword(accountId, { session } = {}) {
  return Account.findById(accountId, null, { session })
    .select('+passwordHash +passwordSalt -sessions')
    .lean();
}

async function list({
  status,
  search,
  roleId,
  roleCode,
  departmentId,
  teamId,
  page = 1,
  limit = 20,
} = {}) {
  const filter = {};

  if (status) {
    filter.status = status;
  }

  const normalizedSearch = normalizeSearchTerm(search);
  const emailRegex = buildPrefixRegex(normalizedSearch.toLowerCase());
  const postLookupMatches = [];

  if (emailRegex) {
    postLookupMatches.push({
      email: emailRegex,
    });
  }

  if (roleId) {
    postLookupMatches.push({ 'roleAssignments.roleId': toObjectId(roleId) });
  }

  if (roleCode) {
    postLookupMatches.push({ 'roleAssignments.roleCode': normalizeSearchTerm(roleCode).toUpperCase() });
  }

  if (departmentId) {
    postLookupMatches.push({
      roleAssignments: {
        $elemMatch: {
          scopeType: accessScopeTypes.DEPARTMENT,
          scopeId: toObjectId(departmentId),
        },
      },
    });
  }

  if (teamId) {
    postLookupMatches.push({
      roleAssignments: {
        $elemMatch: {
          scopeType: accessScopeTypes.TEAM,
          scopeId: toObjectId(teamId),
        },
      },
    });
  }

  const basePipeline = [
    { $match: filter },
    {
      $lookup: {
        from: AccessAssignment.collection.name,
        let: { accountId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$accountId', '$$accountId'] },
                  { $eq: ['$status', accessAssignmentStatuses.ACTIVE] },
                ],
              },
            },
          },
        ],
        as: 'accessAssignments',
      },
    },
    {
      $lookup: {
        from: Role.collection.name,
        localField: 'accessAssignments.roleId',
        foreignField: '_id',
        as: 'roleDocs',
      },
    },
    {
      $addFields: {
        roleAssignments: {
          $map: {
            input: '$accessAssignments',
            as: 'assignment',
            in: {
              $let: {
                vars: {
                  role: {
                    $first: {
                      $filter: {
                        input: '$roleDocs',
                        as: 'role',
                        cond: { $eq: ['$$role._id', '$$assignment.roleId'] },
                      },
                    },
                  },
                },
                in: {
                  assignmentId: '$$assignment._id',
                  roleId: '$$assignment.roleId',
                  roleCode: '$$role.code',
                  roleName: '$$role.name',
                  scopeType: '$$assignment.scopeType',
                  scopeId: '$$assignment.scopeId',
                  customPermissionIds: '$$assignment.customPermissions',
                  overridePermissionIds: {
                    $cond: [
                      {
                        $and: [
                          { $ne: [{ $type: '$$assignment.overridePermissions' }, 'missing'] },
                          { $ne: ['$$assignment.overridePermissions', null] },
                        ],
                      },
                      '$$assignment.overridePermissions',
                      null,
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      $addFields: {
        roles: {
          $reduce: {
            input: '$roleAssignments.roleCode',
            initialValue: [],
            in: {
              $cond: [
                { $ifNull: ['$$this', false] },
                { $setUnion: ['$$value', ['$$this']] },
                '$$value',
              ],
            },
          },
        },
      },
    },
    ...(postLookupMatches.length ? [{ $match: { $and: postLookupMatches } }] : []),
  ];

  const [items, totalResult] = await Promise.all([
    Account.aggregate([
      ...basePipeline,
      { $sort: { createdAt: -1 } },
      { $skip: getPaginationOffset({ page, limit }) },
      { $limit: limit },
      {
        $project: {
          passwordHash: 0,
          passwordSalt: 0,
          sessions: 0,
          accessAssignments: 0,
          roleDocs: 0,
        },
      },
    ]),
    Account.aggregate([
      ...basePipeline,
      { $count: 'total' },
    ]),
  ]);
  const total = totalResult[0]?.total || 0;

  return toPaginatedResult({
    items,
    total,
    page,
    limit,
  });
}

async function updateStatus(accountId, status, { session } = {}) {
  const now = new Date();
  return Account.findByIdAndUpdate(
    accountId,
    { $set: { status, deactivatedAt: status === accountStatuses.ACTIVE ? null : now } },
    { returnDocument: 'after', session },
  ).select('-passwordHash -passwordSalt -sessions').lean();
}

async function updateEmail(accountId, email, { session } = {}) {
  const now = new Date();

  return Account.findByIdAndUpdate(
    accountId,
    {
      $inc: { tokenVersion: 1 },
      $set: {
        email,
        'sessions.$[activeSession].revokedAt': now,
      },
    },
    {
      returnDocument: 'after',
      session,
      arrayFilters: [{
        'activeSession.revokedAt': null,
        'activeSession.expiresAt': { $gt: now },
      }],
    },
  ).select('-passwordHash -passwordSalt -sessions').lean();
}

async function updatePassword(
  accountId,
  { passwordHash, passwordSalt, mustChangePassword },
  { session, expectedPassword } = {},
) {
  const now = new Date();
  const update = {
    $inc: { tokenVersion: 1 },
    $set: {
      passwordHash,
      passwordSalt,
      ...(typeof mustChangePassword === 'boolean' ? { mustChangePassword } : {}),
      'sessions.$[activeSession].revokedAt': now,
    },
  };
  const options = {
    returnDocument: 'after',
    session,
    arrayFilters: [{
      'activeSession.revokedAt': null,
      'activeSession.expiresAt': { $gt: now },
    }],
  };

  const query = expectedPassword
    ? { _id: accountId, status: accountStatuses.ACTIVE, passwordHash: expectedPassword.passwordHash, passwordSalt: expectedPassword.passwordSalt }
    : accountId;
  const operation = expectedPassword
    ? Account.findOneAndUpdate(query, update, options)
    : Account.findByIdAndUpdate(query, update, options);

  return operation.select('-passwordHash -passwordSalt -sessions').lean();
}

async function revokeActiveSessions(accountId, { session } = {}) {
  const now = new Date();

  return Account.findByIdAndUpdate(
    accountId,
    {
      $inc: { tokenVersion: 1 },
      $set: {
        'sessions.$[activeSession].revokedAt': now,
      },
    },
    {
      returnDocument: 'after',
      session,
      arrayFilters: [{
        'activeSession.revokedAt': null,
        'activeSession.expiresAt': { $gt: now },
      }],
    },
  ).select('-passwordHash -passwordSalt -sessions').lean();
}

async function archive(accountId, { session } = {}) {
  const now = new Date();

  return Account.findByIdAndUpdate(
    accountId,
    {
      $inc: { tokenVersion: 1 },
      $set: {
        status: accountStatuses.ARCHIVED,
        'sessions.$[activeSession].revokedAt': now,
      },
    },
    {
      returnDocument: 'after',
      session,
      arrayFilters: [{
        'activeSession.revokedAt': null,
        'activeSession.expiresAt': { $gt: now },
      }],
    },
  ).select('-passwordHash -passwordSalt -sessions').lean();
}

async function findAuthAccountByEmail(email) {
  const results = await Account.aggregate(buildAuthAggregation({ email }, { includePassword: true }));
  return results[0] || null;
}

async function findAuthAccountByGoogleId(googleId) {
  const results = await Account.aggregate(buildAuthAggregation({ googleId }, { includePassword: false }));
  return results[0] || null;
}

async function linkGoogleAccount(accountId, { googleId, avatarUrl } = {}, { session } = {}) {
  const update = {
    $set: {
      googleId,
      authProvider: 'GOOGLE',
      ...(avatarUrl ? { avatarUrl } : {}),
    },
  };
  return Account.findByIdAndUpdate(accountId, update, { session, returnDocument: 'after' }).lean();
}

async function findAuthAccountByMicrosoftId(microsoftId) {
  const results = await Account.aggregate(buildAuthAggregation({ microsoftId }, { includePassword: false }));
  return results[0] || null;
}

async function linkMicrosoftAccount(accountId, { microsoftId, avatarUrl } = {}, { session } = {}) {
  const update = {
    $set: {
      microsoftId,
      authProvider: 'MICROSOFT',
      ...(avatarUrl ? { avatarUrl } : {}),
    },
  };
  return Account.findByIdAndUpdate(accountId, update, { session, returnDocument: 'after' }).lean();
}

async function findMinimalAuthStateById(accountId) {
  const results = await Account.aggregate(buildMinimalAuthStateAggregation(accountId));
  return results[0] || null;
}

async function findAuthAccountById(accountId, { includePassword = false, includeSources = false } = {}) {
  // Admin details need the same snapshot for active assignments and their permission codes.
  if (includePassword || includeSources) {
    const results = await Account.aggregate(
      buildAuthAggregation({ _id: toObjectId(accountId) }, { includePassword, includeSources }),
    );
    return results[0] || null;
  }
  // The pilot always reads current assignments, including activation and expiry boundaries.
  const useCache = process.env.ACTION_RBAC_ENABLED !== 'true';
  const cachedAuthorization = useCache && await readCachedAuthorization(accountId);

  if (cachedAuthorization) {
    const authState = await findMinimalAuthStateById(accountId);
    return authState ? { ...authState, ...cachedAuthorization } : null;
  }

  const results = await Account.aggregate(
    buildAuthAggregation({ _id: toObjectId(accountId) }, { includePassword: false }),
  );
  const authModel = results[0] || null;

  if (authModel && useCache) {
    await writeCachedAuthorization(accountId, {
      roles: authModel.roles,
      permissions: authModel.permissions,
      scopes: authModel.scopes,
    });
  }

  return authModel;
}

async function appendSession(accountId, sessionData, { session } = {}) {
  return Account.updateOne(
    { _id: accountId },
    {
      $push: {
        sessions: {
          $each: [sessionData],
          $slice: -MAX_REFRESH_SESSIONS_PER_ACCOUNT,
        },
      },
    },
    { session },
  );
}

async function rotateRefreshSession(refreshTokenHash, nextSessionData, { session } = {}) {
  const now = new Date();

  return Account.findOneAndUpdate(
    {
      sessions: {
        $elemMatch: {
          refreshTokenHash,
          revokedAt: null,
          expiresAt: { $gt: now },
        },
      },
    },
    [
      {
        $set: {
          sessions: {
            $slice: [
              {
                $concatArrays: [
                  {
                    $map: {
                      input: '$sessions',
                      as: 'session',
                      in: {
                        $cond: [
                          {
                            $and: [
                              { $eq: ['$$session.refreshTokenHash', refreshTokenHash] },
                              { $eq: ['$$session.revokedAt', null] },
                              { $gt: ['$$session.expiresAt', now] },
                            ],
                          },
                          {
                            $mergeObjects: [
                              '$$session',
                              {
                                revokedAt: now,
                                replacedBySessionId: nextSessionData.sessionId,
                              },
                            ],
                          },
                          '$$session',
                        ],
                      },
                    },
                  },
                  [nextSessionData],
                ],
              },
              -MAX_REFRESH_SESSIONS_PER_ACCOUNT,
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true, session },
  ).lean();
}

async function revokeRefreshSession(refreshTokenHash, { session } = {}) {
  return Account.updateOne(
    {
      sessions: {
        $elemMatch: {
          refreshTokenHash,
          revokedAt: null,
        },
      },
    },
    {
      $set: {
        'sessions.$.revokedAt': new Date(),
      },
    },
    { session },
  );
}

async function revokeRefreshSessionAndReturn(refreshTokenHash, { session } = {}) {
  return Account.findOneAndUpdate(
    {
      sessions: {
        $elemMatch: { refreshTokenHash, revokedAt: null },
      },
    },
    { $set: { 'sessions.$.revokedAt': new Date() } },
    { returnDocument: 'after', session },
  ).lean();
}

async function findAccountByRefreshToken(refreshTokenHash, { session } = {}) {
  return Account.findOne(
    { 'sessions.refreshTokenHash': refreshTokenHash },
    null,
    { session },
  ).lean();
}

async function revokeRefreshSessionFamily(accountId, sessionIds, { session } = {}) {
  const now = new Date();
  return Account.findOneAndUpdate(
    { _id: accountId },
    [{
      $set: {
        sessions: {
          $map: {
            input: '$sessions',
            as: 'refreshSession',
            in: {
              $cond: [
                {
                  $and: [
                    { $in: ['$$refreshSession.sessionId', sessionIds] },
                    { $eq: ['$$refreshSession.revokedAt', null] },
                  ],
                },
                { $mergeObjects: ['$$refreshSession', { revokedAt: now }] },
                '$$refreshSession',
              ],
            },
          },
        },
        tokenVersion: { $add: [{ $ifNull: ['$tokenVersion', 0] }, 1] },
      },
    }],
    { returnDocument: 'after', updatePipeline: true, session },
  ).lean();
}

async function updateLastLogin(accountId, ipAddress, { session } = {}) {
  return Account.updateOne(
    { _id: accountId },
    {
      $set: {
        lastLoginAt: new Date(),
        lastLoginIp: ipAddress || null,
      },
    },
    { session },
  );
}

async function findAccountByActiveRefreshToken(refreshTokenHash) {
  return Account.findOne({
    sessions: {
      $elemMatch: {
        refreshTokenHash,
        revokedAt: null,
        expiresAt: { $gt: new Date() },
      },
    },
  }).lean();
}

async function listMigrationAccounts() {
  return Account.find({}).select('_id email status').lean();
}

async function countByStatus() {
  const rows = await Account.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const counts = rows.reduce((result, row) => ({ ...result, [row._id]: row.count }), {});
  return {
    total: rows.reduce((total, row) => total + row.count, 0),
    active: counts[accountStatuses.ACTIVE] || 0,
  };
}

async function listActiveDirectory({ search, matchingAccountIds = [], limit = 50 } = {}) {
  const normalizedSearch = normalizeSearchTerm(search);
  const emailRegex = buildCaseInsensitivePrefixRegex(normalizedSearch);
  return Account.find({
    status: accountStatuses.ACTIVE,
    ...(emailRegex ? { $or: [{ email: emailRegex }, { _id: { $in: matchingAccountIds } }] } : {}),
  })
    .select('_id email status')
    .sort({ email: 1 })
    .limit(limit)
    .lean();
}

async function findActiveByIds(accountIds = []) {
  return Account.find({ _id: { $in: accountIds }, status: accountStatuses.ACTIVE })
    .select('_id')
    .lean();
}

async function updateOperatingCost(accountId, payload, { session } = {}) {
  return Account.findByIdAndUpdate(accountId, { $set: payload }, { returnDocument: 'after', session })
    .select('-passwordHash -passwordSalt -sessions').lean();
}

async function listOperatingCostAccounts(accountIds = []) {
  return Account.find({ _id: { $in: accountIds } })
    .select('_id status operatingCostAmount operatingCostStartedAt deactivatedAt createdAt')
    .lean();
}

async function purgeExpiredSessions(accountId, beforeDate = new Date()) {
  return Account.updateOne(
    { _id: accountId },
    {
      $pull: {
        sessions: {
          expiresAt: { $lte: beforeDate },
        },
      },
    },
  );
}

module.exports = {
  PERMISSION_CACHE_TTL_SECONDS,
  MAX_REFRESH_SESSIONS_PER_ACCOUNT,
  getPermissionCacheKey,
  buildAuthAggregation,
  create,
  findByEmail,
  findById,
  findByIdWithPassword,
  findActiveByIds,
  listOperatingCostAccounts,
  list,
  updateStatus,
  updateEmail,
  updateOperatingCost,
  updatePassword,
  revokeActiveSessions,
  archive,
  findAuthAccountByEmail,
  findAuthAccountByGoogleId,
  findAuthAccountByMicrosoftId,
  findAuthAccountById,
  linkGoogleAccount,
  linkMicrosoftAccount,
  appendSession,
  rotateRefreshSession,
  revokeRefreshSession,
  revokeRefreshSessionAndReturn,
  findAccountByRefreshToken,
  revokeRefreshSessionFamily,
  updateLastLogin,
  findAccountByActiveRefreshToken,
  listActiveDirectory,
  listMigrationAccounts,
  countByStatus,
  purgeExpiredSessions,
  invalidatePermissionCache: deleteCachedAuthorization,
};
