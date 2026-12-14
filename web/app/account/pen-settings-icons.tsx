import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function Icon({ children, width = 18, height = 18, ...props }: IconProps) {
  return <svg aria-hidden="true" width={width} height={height} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" {...props}>
    {children}
  </svg>;
}

export function UserRoundIcon(props: IconProps) {
  return <Icon {...props}><circle cx="12" cy="8" r="5" /><path d="M20 21a8 8 0 0 0-16 0" /></Icon>;
}

export function ActivityIcon(props: IconProps) {
  return <Icon {...props}><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" /></Icon>;
}

export function ContactRoundIcon(props: IconProps) {
  return <Icon {...props}><path d="M16 2v2" /><path d="M17.915 22a6 6 0 0 0-12 0" /><path d="M8 2v2" /><circle cx="12" cy="12" r="4" /><rect x="3" y="4" width="18" height="18" rx="2" /></Icon>;
}

export function ShieldIcon(props: IconProps) {
  return <Icon {...props}><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" /></Icon>;
}

export function Link2Icon(props: IconProps) {
  return <Icon {...props}><path d="M9 17H7A5 5 0 0 1 7 7h2" /><path d="M15 7h2a5 5 0 1 1 0 10h-2" /><line x1="8" x2="16" y1="12" y2="12" /></Icon>;
}

export function Settings2Icon(props: IconProps) {
  return <Icon {...props}><path d="M20 7h-9" /><path d="M14 17H5" /><circle cx="17" cy="17" r="3" /><circle cx="7" cy="7" r="3" /></Icon>;
}

export function ChevronDownIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><path d="m6 9 6 6 6-6" /></Icon>;
}

export function ChevronRightIcon(props: IconProps) {
  return <Icon width={18} height={18} {...props}><path d="m9 18 6-6-6-6" /></Icon>;
}

export function CircleCheckIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></Icon>;
}

export function CircleOffIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><circle cx="12" cy="12" r="10" /><path d="m4.9 4.9 14.2 14.2" /></Icon>;
}

export function AlertCircleIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><circle cx="12" cy="12" r="10" /><line x1="12" x2="12" y1="8" y2="12" /><line x1="12" x2="12.01" y1="16" y2="16" /></Icon>;
}

export function CheckIcon(props: IconProps) {
  return <Icon width={14} height={14} strokeWidth="2.5" {...props}><path d="M20 6 9 17l-5-5" /></Icon>;
}

export function ExternalLinkIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></Icon>;
}

export function HistoryIcon(props: IconProps) {
  return <Icon width={19} height={19} {...props}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l4 2" /></Icon>;
}

export function LogOutIcon(props: IconProps) {
  return <Icon width={18} height={18} {...props}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" x2="9" y1="12" y2="12" /></Icon>;
}

export function VideoIcon(props: IconProps) {
  return <Icon width={20} height={20} {...props}><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" /><rect x="2" y="6" width="14" height="12" rx="2" /></Icon>;
}

export function MinusIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><path d="M5 12h14" /></Icon>;
}

export function PlusIcon(props: IconProps) {
  return <Icon width={16} height={16} {...props}><path d="M5 12h14" /><path d="M12 5v14" /></Icon>;
}

export function MailIcon(props: IconProps) {
  return <Icon width={17} height={17} {...props}><rect width="20" height="16" x="2" y="4" rx="2" /><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" /></Icon>;
}

export function ArrowUpIcon(props: IconProps) {
  return <Icon width={15} height={15} {...props}><path d="m5 12 7-7 7 7" /><path d="M12 19V5" /></Icon>;
}

export function ArrowDownIcon(props: IconProps) {
  return <Icon width={15} height={15} {...props}><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></Icon>;
}

export function ArrowRightIcon(props: IconProps) {
  return <Icon width={15} height={15} {...props}><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></Icon>;
}

export function MessageSquareTextIcon(props: IconProps) {
  return <Icon width={20} height={20} {...props}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="M13 8H7" /><path d="M17 12H7" /></Icon>;
}
