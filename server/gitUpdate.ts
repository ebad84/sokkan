/** Fast-forward only, and never overwrite ignored files such as runtime databases. */
export const safeGitUpdateArgs = ['merge', '--ff-only', '--no-overwrite-ignore', 'FETCH_HEAD'];
