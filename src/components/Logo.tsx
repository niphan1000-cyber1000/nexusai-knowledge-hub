export function NexusLogo({ className = 'w-7 h-7' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect width="36" height="36" rx="9" fill="#0F172A" stroke="#1E293B" strokeWidth="1.25" />
      <path
        d="M11 25V11L18 18L25 11V25"
        stroke="url(#nexusGrad)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="11" cy="11" r="2" fill="#22D3EE" />
      <circle cx="25" cy="11" r="2" fill="#8B5CF6" />
      <circle cx="18" cy="18" r="2.2" fill="#E2E8F0" />
      <circle cx="11" cy="25" r="2" fill="#22D3EE" />
      <circle cx="25" cy="25" r="2" fill="#8B5CF6" />
      <defs>
        <linearGradient id="nexusGrad" x1="11" y1="11" x2="25" y2="25" gradientUnits="userSpaceOnUse">
          <stop stopColor="#22D3EE" />
          <stop offset="1" stopColor="#8B5CF6" />
        </linearGradient>
      </defs>
    </svg>
  );
}
