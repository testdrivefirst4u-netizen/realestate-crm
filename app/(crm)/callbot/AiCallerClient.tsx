'use client';

import { AiCallerView } from '@/src/modules/callbot/AiCallerView';
import { useCrm } from '../_components/CrmShell';

export function AiCallerClient() {
  const { engine } = useCrm();
  return <AiCallerView leads={engine.data.leads} />;
}
