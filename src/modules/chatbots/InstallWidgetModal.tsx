/** The website chat widget's install script: one line to paste before </body>, with colour/title and a live preview. */
import React, { useEffect, useState } from 'react';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { api } from '../../core/api';
import { Button, Modal, inputCls } from '../../components/ui';

function clearPreview() {
  document.querySelectorAll('script[data-bcwc-preview]').forEach((s) => s.remove());
  document.querySelectorAll('.bcwc-btn, .bcwc-panel, .bcwc-greet').forEach((e) => e.remove());
}

export const InstallWidgetModal: React.FC<{ open: boolean; onClose: () => void; subtitle?: string }> = ({ open, onClose, subtitle }) => {
  const [info, setInfo] = useState<{ base: string; slug: string } | null>(null);
  const [color, setColor] = useState('#2f6fb0');
  const [title, setTitle] = useState('Chat with us');
  const [copied, setCopied] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => { if (open && !info) api.botChats.embed().then(setInfo).catch(() => setInfo({ base: '', slug: '' })); }, [open, info]);
  useEffect(() => () => clearPreview(), []);
  const base = info?.base || 'https://your-app-url';
  const slug = info?.slug || 'your-company';
  const src = `${base}/api/public/webchat/${slug}/widget`;
  const snippet = `<script src="${src}" data-color="${color}" data-title="${title}" async></script>`;
  const copy = async () => { try { await navigator.clipboard.writeText(snippet); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* ignore */ } };
  const preview = () => { clearPreview(); const s = document.createElement('script'); s.src = src; s.async = true; s.setAttribute('data-color', color); s.setAttribute('data-title', title); s.setAttribute('data-bcwc-preview', '1'); document.body.appendChild(s); setPreviewing(true); };
  const stop = () => { clearPreview(); setPreviewing(false); };
  return (
    <Modal open={open} onClose={() => { stop(); onClose(); }} title="Install on your website" subtitle={subtitle || 'Add one line of code to your site — the chat bubble runs your live Website bot.'} width="md">
      <div className="flex flex-wrap items-end gap-4">
        <label className="text-xs font-semibold text-[#5E778C]">Bubble colour<input type="color" value={color} onChange={(e) => setColor(e.target.value)} className="mt-1 block h-9 w-16 cursor-pointer rounded border border-[#D3E3F0] bg-white p-0.5" aria-label="Bubble colour" /></label>
        <label className="min-w-[160px] flex-1 text-xs font-semibold text-[#5E778C]">Title<input className={`${inputCls} mt-1`} maxLength={40} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      </div>
      <label className="mt-3 block text-xs font-semibold text-[#5E778C]">Paste before <code className="rounded bg-[#EEF3F7] px-1 text-[#0B5E9C]">&lt;/body&gt;</code>:</label>
      <textarea readOnly value={snippet} rows={2} className="mt-1 w-full resize-none rounded-lg border border-[#D3E3F0] bg-[#F7FAFC] px-3 py-2 font-mono text-[12px] text-[#0B2A44]" onFocus={(e) => e.currentTarget.select()} />
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" size="sm" icon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy code'}</Button>
        {previewing ? <Button variant="secondary" size="sm" icon={<EyeOff size={14} />} onClick={stop}>Stop preview</Button> : <Button variant="secondary" size="sm" icon={<Eye size={14} />} onClick={preview}>Preview here</Button>}
      </div>
      <p className="mt-3 text-[11px] text-[#5E778C]">The bubble shows only when a chatbot is <strong>Active</strong> with the <strong>Website</strong> channel ticked.</p>
    </Modal>
  );
};
