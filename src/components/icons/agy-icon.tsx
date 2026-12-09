import type { SVGProps } from 'react';
import { cn } from '@/lib/utils';

interface IAgyIconProps extends SVGProps<SVGSVGElement> {
  size?: number | string;
}

const AgyIcon = ({ className, size, ...props }: IAgyIconProps) => (
  <svg
    {...props}
    height={size ?? '1em'}
    width={size ?? '1em'}
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    className={cn('shrink-0', className)}
  >
    <path
      d="M12 2L3.5 19.5h3.3l2-4.2h6.4l2 4.2h3.3L12 2Zm0 5.4 2.1 4.6H9.9L12 7.4Zm0 11.6a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5Z"
      fill="currentColor"
    />
  </svg>
);

export default AgyIcon;
