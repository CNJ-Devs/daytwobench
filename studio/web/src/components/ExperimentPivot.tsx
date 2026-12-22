import { useState } from 'react';
import { Grid2X2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import type { Aggregate } from '../../../src/core/aggregate-model';
import { pivotAxes, pivotTable, type PivotAxis } from '../../../src/core/pivot';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group';
import { TrustBadge } from './ProofPanel';

const names = { trackId: 'pivotTrack', model: 'pivotModel', profile: 'pivotProfile', harness: 'pivotHarness' } as const;
export function ExperimentPivot({ board }: { board: Aggregate }) {
  const { t, num } = useI18n();
  const [axis, change] = useState<PivotAxis>('trackId');
  const table = board.pivots?.[axis] ?? pivotTable(board.rows, board.standings, axis);
  return <section className="panel experiment-pivot">
    <div className="panel-heading"><div className="heading-cluster"><Grid2X2 aria-hidden="true" /><h2>{t('pivotTitle')}</h2></div>
      <ToggleGroup type="single" aria-label={t('pivotTitle')} value={axis}
        onValueChange={v => { if (v) change(v as PivotAxis); }}>
        {pivotAxes.map(k => <ToggleGroupItem key={k} value={k}>{t(names[k])}</ToggleGroupItem>)}
      </ToggleGroup>
    </div>
    <Table aria-label={t(names[axis])}>
      <TableHeader><TableRow><TableHead scope="col">{t('workflow')}</TableHead>
        {table.columns.map(c => <TableHead key={c} scope="col"><code>{c}</code></TableHead>)}
      </TableRow></TableHeader>
      <TableBody>{table.rows.map(row => <TableRow key={row.armId}>
        <TableHead scope="row"><strong>{row.displayName}</strong><TrustBadge level={row.trust} /></TableHead>
        {row.cells.map((cell, i) => <TableCell key={table.columns[i]}>{cell ? <div className="pivot-value">
          <strong>{num(cell.rate * 100)}%</strong><small>{cell.passed} / {cell.total}</small>
        </div> : '—'}</TableCell>)}
      </TableRow>)}</TableBody>
    </Table>
    <div className="table-footer">{t('pivotHelp')}</div>
  </section>;
}
