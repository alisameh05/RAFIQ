export function RestrictedAccountMessage({ supportContact }: { supportContact?: string }) {
  return <>
    <p>New sessions and hosted synchronization are blocked.</p>
    <p>Queued recordings on this device remain encrypted and locked until your account is reinstated and you sign in again.</p>
    {supportContact && <p>Contact <a href={'mailto:' + supportContact}>{supportContact}</a> for RAFIQ support.</p>}
    <p>Sign in again after your access is restored.</p>
  </>;
}
