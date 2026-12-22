function toApprovalPersonDto(profile) {
  return profile ? { fullName: profile.fullName || null, employeeCode: profile.employeeCode || null } : null;
}

function toApprovalChainDto(steps, profilesByAccountId) {
  return (steps || []).map((step) => {
    const approverAccountId = step.approverAccountId ? String(step.approverAccountId) : null;
    const actedByAccountId = step.actedByAccountId ? String(step.actedByAccountId) : null;
    return {
      level: step.level,
      approverAccountId,
      status: step.status,
      actedByAccountId,
      actedAt: step.actedAt || null,
      comment: step.comment || null,
      approver: toApprovalPersonDto(profilesByAccountId?.get(approverAccountId)),
      actedBy: toApprovalPersonDto(profilesByAccountId?.get(actedByAccountId)),
    };
  });
}

module.exports = { toApprovalChainDto };
