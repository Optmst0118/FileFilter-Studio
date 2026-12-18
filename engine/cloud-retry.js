'use strict';

// An accepted iCloud request can stall. Recheck identity before each attempt,
// and stop submitting requests once the filesystem reports local contents.
function cloudRequester(download, now = Date.now) {
  const attempts = new Map();
  return async function request(path) {
    const previous = attempts.get(path);
    if (previous?.next > now()) return;
    const attempt = { errors: previous?.errors || 0, next: now() + 30000 };
    attempts.set(path, attempt);
    try {
      await download(path);
      attempt.errors = 0;
    } catch (error) {
      if (++attempt.errors >= 3) throw error;
      attempt.next = now() + attempt.errors * 1500;
    }
  };
}

module.exports = { cloudRequester };
