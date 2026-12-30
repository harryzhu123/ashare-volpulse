// 与 docs/588000/backtest.py 共用冻结的 #28791。构建时打包，运行时不读磁盘。
import strategies from '../../docs/588000/strategies.json';

export const V3_BEAR = strategies['V3-Bear'];
