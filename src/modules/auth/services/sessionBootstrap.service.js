// Optional shell data must not keep a valid session waiting on one slow subsystem.
const SECTION_TIMEOUT_MS = 1200;

async function optionalSection(load) {
  let timer;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, SECTION_TIMEOUT_MS);
    });
    return await Promise.race([load(), deadline]);
  } catch {
    // An omitted section falls back to its existing, independently retried endpoint.
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function getSessionBootstrap(auth, account) {
  if (auth.mustChangePassword || auth.passwordSetupRequired || auth.profileSetupRequired
    || account.mustChangePassword || account.passwordSetupRequired) return undefined;

  const [profile, teams, chat, notifications] = await Promise.all([
    optionalSection(() => require('../../hr/public').getMyProfile(auth)),
    optionalSection(() => require('../../integration/public').teamsChat.getOAuthStatus(auth.accountId, Boolean(account.microsoftId))),
    optionalSection(() => require('../../chat/public').getUnreadCount(auth)),
    optionalSection(() => require('../../notification/public').getUnreadCount(auth.accountId)),
  ]);
  return { profile, teams, chat, notifications };
}

module.exports = { getSessionBootstrap };
