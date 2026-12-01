import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { navViewOf } from '@/components/features/mission-control/board-model';
import type { TBoardView } from '@/components/features/mission-control/board-model';

/** MC-1's order (Answers is the default view and comes first), then MC-2's Fleet & cost. */
const VIEWS: Array<{ view: TBoardView; label: string }> = [
  { view: 'answers', label: 'Answers' },
  { view: 'board', label: 'Board' },
  { view: 'portfolio', label: 'Portfolio' },
  { view: 'fleet', label: 'Fleet & cost' },
];

/** The view nav; Answers carries the count of items with an agent reply the owner did not read (ADR-0051 §7). */
const MissionViewNav = ({
  view,
  legacyOpen,
  unreadReplyItems,
  onSelect,
}: {
  view: TBoardView;
  legacyOpen: boolean;
  unreadReplyItems: number | undefined;
  onSelect: () => void;
}) => (
  <nav aria-label="Mission Control views" className="flex gap-1">
    {VIEWS.map((entry) => {
      const current = !legacyOpen && navViewOf(view) === entry.view;
      const unread = entry.view === 'answers' ? unreadReplyItems ?? 0 : 0;
      return (
        <Link key={entry.view} href={`/mission-control?view=${entry.view}`} shallow
          className={buttonVariants({ size: 'sm', variant: current ? 'secondary' : 'ghost' })}
          aria-current={current ? 'page' : undefined}
          onClick={onSelect} data-view-link={entry.view}>
          {entry.label}
          {unread > 0 && (
            <span className="ml-1 rounded-full bg-ui-blue px-1.5 text-[10px] leading-4 text-white" data-nav-unread={unread}
              aria-label={`${unread} items with new replies`}>{unread}</span>
          )}
        </Link>
      );
    })}
  </nav>
);

export default MissionViewNav;
