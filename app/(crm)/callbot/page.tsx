import type { Metadata } from 'next';
import { requireView } from '@/server/core/pageSession';
import { VIEW_TITLES } from '@/src/core/views';
import { AiCallerClient } from './AiCallerClient';

export const metadata: Metadata = { title: VIEW_TITLES.callbot };

export default async function CallbotPage() {
  await requireView('callbot');
  return <AiCallerClient />;
}
