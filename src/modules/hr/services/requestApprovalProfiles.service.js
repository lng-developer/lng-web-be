const profileRepository = require('../repositories/employeeProfile.repository');

async function loadApprovalProfiles(requests = []) {
  const accountIds = new Set();
  for (const request of requests) {
    for (const step of request.approvalChain || []) {
      if (step.approverAccountId) accountIds.add(String(step.approverAccountId));
      if (step.actedByAccountId) accountIds.add(String(step.actedByAccountId));
    }
  }
  if (!accountIds.size) return new Map();

  // A departed employee can still be part of an existing request's approval history.
  const profiles = await profileRepository.listPublicByAccountIds([...accountIds], { includeDeleted: true });
  return new Map(profiles.map((profile) => [String(profile.accountId), profile]));
}

module.exports = { loadApprovalProfiles };
