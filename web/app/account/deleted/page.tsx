'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

export default function AccountDeleted() {
  const heading = useRef<HTMLHeadingElement>(null);
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    let confirmed = false;
    try {
      confirmed = sessionStorage.getItem('rafiq-account-deletion-acknowledged') === '1';
      if (confirmed) sessionStorage.removeItem('rafiq-account-deletion-acknowledged');
    } catch { /* optional acknowledgment storage */ }
    if (confirmed) queueMicrotask(() => setRemoved(true));
    heading.current?.focus();
  }, []);
  return <main className="driver-private">
    <h1 ref={heading} tabIndex={-1}>{removed ? 'Account access removed' : 'RAFIQ account'}</h1>
    {removed && <p>Retained copies are due for purge within 30 days.</p>}
    <Link href="/">Return to RAFIQ</Link>
  </main>;
}
