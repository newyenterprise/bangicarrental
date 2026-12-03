import type { HostChoice } from '@/lib/admin/host-filter';

/** A select of hosts for a GET form: "all hosts" first, then the business and the hosts. */
export function HostSelect({ choices, value, L }: { choices: HostChoice[]; value: string; L: (ms: string, en: string) => string }) {
  return (
    <>
      <label className="sr-only" htmlFor="host">{L('Hos', 'Host')}</label>
      <select id="host" name="host" defaultValue={value} className="field-input">
        <option value="">{L('Semua hos', 'All hosts')}</option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>{choice.label}</option>
        ))}
      </select>
    </>
  );
}
