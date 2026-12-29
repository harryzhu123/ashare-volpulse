import type { AuctionSnapshotRow } from '../../shared/types';

/** 缺少正式开盘价时，只允许回退到同日实际成交的集合竞价。 */
export function resolveOpenPrice(
  open: number | undefined,
  auction: Pick<AuctionSnapshotRow, 'openPrice' | 'auctionTurnover'> | undefined
): number | null {
  if (open !== undefined && Number.isFinite(open) && open > 0) return open;
  if (auction && Number.isFinite(auction.auctionTurnover) && auction.auctionTurnover > 0 &&
      Number.isFinite(auction.openPrice) && auction.openPrice > 0) return auction.openPrice;
  return null;
}
