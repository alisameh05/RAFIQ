/** Clerk runs in single-session mode: it refuses every new sign-in or signup until the current session ends. */
export function sessionActive(code: string | undefined) {
  return code === 'session_exists';
}

export function ActiveSessionNotice() {
  // A full page load, because this tab's Clerk client predates the session it was refused for.
  // eslint-disable-next-line @next/next/no-html-link-for-pages
  return <>An account is already signed in on this browser. <a className="entry-link" href="/account">Open that account</a> and
    sign out before using another one.</>;
}
