/**
 * Every swarm emulator at once: its live screen, what it asks, and an answer for that
 * one emulator. Wallets here are disposable; the owner's own ones never appear.
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react"
import { createPortal } from "react-dom"
import { Box, Button, Flex, Grid, Text, chakra } from "@chakra-ui/react"
import { MAX_SWARM, SWARM_TEST_SEEDS, type SwarmInstance } from "../../shared/emulator-swarm"
import { useUiTranslation } from "../i18n/ui"
import { rpcRequest } from "../lib/rpc"
import { Z } from "../lib/z-index"
import { EmulatorBuildOptions } from "./EmulatorIdentity"
import { loadEmulatorFirmware, type EmulatorFirmwareChoices } from "./EmulatorWalletChooser"
import { ActionButton } from "./ui/ActionButton"

const FIELD = { px: "2", h: "32px", fontSize: "12px", color: "var(--text-0)", bg: "var(--ink-1)", border: "1px solid var(--ink-3)", borderRadius: "md" } as const
type Act = (what: "start" | "answer" | "auto-approve" | "stop" | "erase", body: Record<string, unknown>) => Promise<void>

/** Pixel for pixel: 256 x 64, one bit each. */
function Screen({ data, label }: { data: string | null; label: string }) {
	const ref = useRef<HTMLCanvasElement>(null)
	useEffect(() => {
		const context = ref.current?.getContext("2d")
		if (!context) return
		const bytes = data ? atob(data) : ""
		const image = context.createImageData(256, 64)
		for (let i = 0; i < 256 * 64; i++) {
			const x = i % 256, y = i >> 8
			const light = (bytes.charCodeAt(x + (y >> 3) * 256) >> (y & 7)) & 1 ? 255 : 0
			image.data.set([light, light, light, 255], i * 4)
		}
		context.putImageData(image, 0, 0)
	}, [data])
	return <canvas ref={ref} width={256} height={64} role="img" aria-label={label}
		style={{ display: "block", width: "100%", imageRendering: "pixelated", borderRadius: 6, background: "#000" }} />
}

function EmulatorCard({ it, act }: { it: SwarmInstance; act: Act }) {
	const uiText = useUiTranslation()
	const [entry, setEntry] = useState("")
	const [erasing, setErasing] = useState(false)
	const { prompt } = it
	const me = { id: it.id, boot: it.boot }
	const running = it.state !== "stopped" && it.state !== "failed"
	useEffect(() => { setEntry("") }, [prompt?.id])
	const answer = (reply: Record<string, unknown>) => act("answer", { ...me, prompt: prompt!.id, ...reply })
	const state = prompt ? uiText("Waiting") : { stopped: uiText("Saved"), starting: uiText("Starting…"), ready: uiText("Ready"), busy: uiText("Working…"), stopping: uiText("Stopping…"), failed: uiText("Failed") }[it.state]
	const secret = prompt?.kind === "pin" ? uiText("PIN") : uiText("Passphrase")
	return (
		<Flex data-emulator={it.id} direction="column" gap="2" p="3" borderRadius="14px" bg="rgba(16,16,21,0.98)" border="1px solid" borderColor={prompt ? "var(--gold)" : "var(--ink-3)"} opacity={running ? 1 : 0.75}>
			<Flex justify="space-between" align="baseline" gap="2">
				<Text fontSize="13px" fontWeight="600" color="var(--text-0)" wordBreak="break-all">{it.id}</Text>
				<Text fontSize="11px" color={it.state === "failed" ? "var(--rose)" : prompt ? "var(--gold)" : "var(--text-3)"} whiteSpace="nowrap">{it.firmware && `v${it.firmware} · `}{state}</Text>
			</Flex>
			<Screen data={running ? it.screen : null} label={uiText("Screen of {{wallet}}", { wallet: it.id })} />
			<Box minH="84px" fontSize="12px" color="var(--text-1)" aria-live="polite">
				{it.error && <Text color="var(--rose)">{it.error}</Text>}
				{prompt && <>
					{prompt.title && <Text fontWeight="600">{prompt.title}</Text>}
					{prompt.body && <Text whiteSpace="pre-wrap" overflowWrap="anywhere">{prompt.body}</Text>}
					{prompt.kind === "button"
						? <Flex gap="2" mt="2">
							<ActionButton size="xs" tone="teal" aria-label={uiText("Approve on {{wallet}}", { wallet: it.id })} onClick={() => answer({ approved: true })}>{uiText("Approve")}</ActionButton>
							<ActionButton size="xs" tone="rose" aria-label={uiText("Reject on {{wallet}}", { wallet: it.id })} onClick={() => answer({ approved: false })}>{uiText("Reject")}</ActionButton>
						</Flex>
						: <Flex as="form" gap="2" mt="2" onSubmit={(event: FormEvent) => { event.preventDefault(); void answer({ [prompt.kind]: entry }) }}>
							<chakra.input {...FIELD} flex="1" minW="0" type="password" autoComplete="off" value={entry} placeholder={secret} aria-label={`${secret}: ${it.id}`} onChange={(event: ChangeEvent<HTMLInputElement>) => setEntry(event.target.value)} />
							<ActionButton size="xs" h="32px" type="submit">{uiText("Continue")}</ActionButton>
							<Button size="xs" h="32px" variant="ghost" onClick={() => answer({ approved: false })}>{uiText("Cancel")}</Button>
						</Flex>}
				</>}
				{erasing && <>
					<Text>{uiText("Delete {{wallet}} and its recovery phrase from this computer?", { wallet: it.id })}</Text>
					<Flex gap="2" mt="2">
						<ActionButton size="xs" tone="rose" onClick={() => { setErasing(false); void act("erase", { id: it.id }) }}>{uiText("Delete")}</ActionButton>
						<Button size="xs" variant="ghost" onClick={() => setErasing(false)}>{uiText("Cancel")}</Button>
					</Flex>
				</>}
			</Box>
			<Flex justify="space-between" align="center" gap="2" mt="auto">
				{running
					? <chakra.label display="flex" alignItems="center" gap="1.5" fontSize="11px" color="var(--text-2)" cursor="pointer">
						<input type="checkbox" checked={it.autoApprove} onChange={event => { void act("auto-approve", { ...me, on: event.target.checked }) }} />
						{uiText("Approve every page")}
					</chakra.label>
					: <ActionButton size="xs" tone="teal" onClick={() => act("start", { id: it.id })}>{uiText("Start")}</ActionButton>}
				{it.state === "stopped"
					? <Button size="xs" variant="ghost" color="var(--text-3)" disabled={erasing} onClick={() => setErasing(true)}>{uiText("Delete")}</Button>
					: <Button size="xs" variant="ghost" color="var(--text-2)" aria-label={uiText("Stop {{wallet}}", { wallet: it.id })} disabled={it.state === "stopping"} onClick={() => act("stop", me)}>{it.state === "failed" ? uiText("Close") : uiText("Stop")}</Button>}
			</Flex>
		</Flex>
	)
}

export function EmulatorSwarm({ onClose }: { onClose: () => void }) {
	const uiText = useUiTranslation()
	const [all, setAll] = useState<SwarmInstance[]>([])
	const [problem, setProblem] = useState("")
	const [firmware, setFirmware] = useState<EmulatorFirmwareChoices | null>(null)
	const [build, setBuild] = useState("")
	const [seed, setSeed] = useState("random")
	const [count, setCount] = useState("4")
	const panel = useRef<HTMLDivElement>(null)

	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined
		let open = true
		const read = async () => {
			try {
				const { instances } = await rpcRequest<{ instances: SwarmInstance[] }>("emulatorSwarm", { what: "list" }, 5000)
				if (open) setAll(instances)
			} catch (error: any) { if (open) setProblem(error?.message || uiText("Try again")) }
			if (open) timer = setTimeout(read, 250)
		}
		void read()
		void loadEmulatorFirmware().then(choices => { if (open) setFirmware(choices) })
		panel.current?.focus()
		return () => { open = false; clearTimeout(timer) }
	}, [])

	const act = useCallback<Act>(async (what, body) => {
		setProblem("")
		try { await rpcRequest("emulatorSwarm", { what, body }, 60000) }
		catch (error: any) { setProblem(error?.message || uiText("Try again")) }
	}, [uiText])
	const running = all.filter(it => it.state !== "stopped")
	const free = MAX_SWARM - running.length
	const add = (event: FormEvent) => {
		event.preventDefault()
		for (let n = Math.min(Number(count) || 1, free); n > 0; n--) void act("start", { seed, build: build || null })
	}
	return createPortal(
		<Flex ref={panel} tabIndex={-1} position="fixed" inset="0" zIndex={Z.dialog} direction="column" gap="3" p="5" bg="var(--ink-0)" outline="none"
			role="dialog" aria-modal="true" aria-label={uiText("Emulator swarm")} onKeyDown={event => { if (event.key === "Escape") onClose() }}>
			<Flex justify="space-between" align="flex-start" gap="4">
				<Box>
					<Text fontSize="lg" fontWeight="700" color="var(--text-0)">{uiText("Emulator swarm")}</Text>
					<Text fontSize="12px" color="var(--text-2)">{uiText("Each emulator runs on its own with a disposable test wallet. Never send real money to one.")}</Text>
				</Box>
				<Button size="sm" variant="ghost" onClick={onClose}>{uiText("Close")}</Button>
			</Flex>
			<Flex as="form" onSubmit={add} gap="2" wrap="wrap" align="center">
				<chakra.input {...FIELD} w="64px" type="number" min={1} max={Math.max(free, 1)} aria-label={uiText("How many emulators")} value={count} onChange={(event: ChangeEvent<HTMLInputElement>) => setCount(event.target.value)} />
				<chakra.select {...FIELD} aria-label={uiText("Recovery phrase")} value={seed} onChange={(event: ChangeEvent<HTMLSelectElement>) => setSeed(event.target.value)}>
					<option value="random">{uiText("New random recovery phrase")}</option>
					{Object.keys(SWARM_TEST_SEEDS).map(name => <option key={name} value={name}>{uiText("Public test phrase: {{word}} …", { word: name })}</option>)}
				</chakra.select>
				<chakra.select {...FIELD} maxW="360px" aria-label={uiText("Emulator firmware")} value={build} onChange={(event: ChangeEvent<HTMLSelectElement>) => setBuild(event.target.value)}>
					<EmulatorBuildOptions builds={firmware?.builds ?? []} next={null} />
				</chakra.select>
				<ActionButton type="submit" size="sm" tone="primary" disabled={free < 1}>{uiText("Start")}</ActionButton>
				{running.length > 0 && <Button size="sm" variant="ghost" onClick={() => running.forEach(it => { void act("stop", { id: it.id, boot: it.boot }) })}>{uiText("Stop all")}</Button>}
			</Flex>
			{problem && <Text role="alert" fontSize="12px" color="var(--rose)">{problem}</Text>}
			<Box flex="1" overflowY="auto">
				{all.length
					? <Grid templateColumns="repeat(auto-fill, minmax(280px, 1fr))" gap="3" pb="4">{all.map(it => <EmulatorCard key={it.id} it={it} act={act} />)}</Grid>
					: <Text fontSize="13px" color="var(--text-3)">{uiText("No emulators yet. Choose how many and press Start.")}</Text>}
			</Box>
		</Flex>,
		document.body,
	)
}
