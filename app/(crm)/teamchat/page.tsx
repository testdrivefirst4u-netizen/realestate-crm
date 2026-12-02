import type { Metadata } from 'next';
import { requireView } from '@/server/core/pageSession';
import { VIEW_TITLES } from '@/src/core/views';
import { TeamChatClient } from './TeamChatClient';

export const metadata: Metadata = { title: VIEW_TITLES.teamchat };

export default async function TeamChatPage() {
  await requireView('teamchat');
  return <TeamChatClient />;
}
