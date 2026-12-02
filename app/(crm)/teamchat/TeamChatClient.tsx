'use client';

import { TeamChatView } from '@/src/modules/teamchat/TeamChatView';
import { useCrm } from '../_components/CrmShell';

export function TeamChatClient() {
  const { engine, openLead } = useCrm();
  return <TeamChatView currentUser={engine.currentUser} leads={engine.data.leads} onOpenLead={openLead} />;
}
