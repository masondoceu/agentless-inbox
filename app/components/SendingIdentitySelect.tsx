import type { SendingIdentity } from "shared/identity";

export default function SendingIdentitySelect({ identities, value, disabled, onChange }: {
	identities: SendingIdentity[]; value: string; disabled?: boolean; onChange: (id: string) => void;
}) {
	const active = identities.filter((identity) => identity.active);
	return <label className="block text-sm">
		Sending identity
		<select className="mt-1 block w-full rounded border border-kumo-line bg-kumo-base p-2" value={value}
			disabled={disabled || !active.length} onChange={(event) => onChange(event.target.value)}>
			{!active.some(({ id }) => id === value) && <option value={value} disabled>Choose a sending identity</option>}
			{active.map(({ id, name, email }) => <option key={id} value={id}>{name && name !== email ? `${name} <${email}>` : email}</option>)}
		</select>
	</label>;
}
