'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, Plus } from 'lucide-react';
import type { CompanyDetail } from '@/server/platform/contract';
import { CopyRow, TempPasswordPanel } from '../../../_components/SecretPanel';
import { Button, Card, LinkButton } from '../../../_components/ui';

export function CreatedPanel({
  company,
  adminEmail,
  password,
  onCreateAnother,
}: {
  company: CompanyDetail;
  adminEmail: string;
  password?: string;
  onCreateAnother: () => void;
}) {
  const [origin, setOrigin] = useState('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    setOrigin(window.location.origin);
    headingRef.current?.focus();
  }, []);
  const signInUrl = `${origin}/`;

  return (
    <Card className="max-w-2xl">
      <div className="flex items-start gap-3 border-b border-[#E3EDF5] px-5 py-4">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#067647]" aria-hidden />
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="text-[15px] font-semibold outline-none">
            {company.name} is ready
          </h2>
          <p className="mt-0.5 text-[13.5px] text-[#4E6779]">
            Workspace <span className="font-mono">{company.slug}</span> ({company.id}) was created with its first administrator. Share these sign-in details with them.
          </p>
        </div>
      </div>
      <div className="space-y-4 px-5 py-5">
        {password ? (
          <TempPasswordPanel email={adminEmail} password={password} />
        ) : (
          <>
            <CopyRow label="Administrator e-mail" value={adminEmail} mono={false} />
            <p className="rounded-lg border border-[#D3E3F0] bg-[#F7FAFD] px-3.5 py-3 text-[13.5px] text-[#2E4A62]">
              The administrator signs in with the password you set on the form.
            </p>
          </>
        )}
        {origin && <CopyRow label="CRM sign-in URL" value={signInUrl} />}
        {company.features?.whatsappCredits && (
          <p className="rounded-lg border border-[#FEDF89] bg-[#FFFAEB] px-3.5 py-3 text-[13.5px] text-[#93370D]">
            {company.features?.whatsappPlatformCard ? (
              <><b>WhatsApp resell is on.</b> Two steps remain, in order: the client connects their number (WhatsApp Campaigns → Connect), then under <b>WhatsApp credits</b> you attach BroaddCast&rsquo;s card on Meta&rsquo;s page and add their first credits. They cannot send a message until both are done.</>
            ) : (
              <><b>WhatsApp wallet is on (client&rsquo;s own card).</b> The client connects their number and attaches their own card on Meta&rsquo;s billing page; you add their first credits under <b>WhatsApp credits</b>. Every send needs wallet credits, and usage shows there for both of you.</>
            )}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-[#E3EDF5] bg-[#F7FAFD] px-5 py-3 rounded-b-xl">
        <Button variant="secondary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={onCreateAnother}>
          Create another
        </Button>
        {company.features?.whatsappCredits && (
          <LinkButton href="/superadmin/whatsapp-credits" variant="secondary">
            WhatsApp credits
          </LinkButton>
        )}
        <LinkButton href={`/superadmin/companies/${encodeURIComponent(company.id)}`} icon={<ArrowRight className="h-4 w-4" aria-hidden />}>
          Open company
        </LinkButton>
      </div>
    </Card>
  );
}
