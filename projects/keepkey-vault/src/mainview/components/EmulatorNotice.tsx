import { useEffect } from "react"
import { Box, Flex, Text } from "@chakra-ui/react"
import type { EmulatorStatus } from "../../shared/types"
import { useUiTranslation } from "../i18n/ui"
import { onRpcMessage } from "../lib/rpc"
import { Z } from "../lib/z-index"

/** Why the emulator ended, or what became of a change to its wallet. It lies over every screen, because a crash
 *  or a failed change takes the one that asked with it, and stays until it is closed or the next change begins. */
export function EmulatorNotice({ message, onMessage }: { message: string | null; onMessage: (message: string | null) => void }) {
	const uiText = useUiTranslation()
	useEffect(() => onRpcMessage("emulator-status", (status: EmulatorStatus) => { if (status.state === "error") onMessage(status.error ?? null) }), [onMessage])
	if (!message) return null
	return (
		<Flex role="alert" position="fixed" left="16px" bottom="16px" zIndex={Z.overlay + 20} maxW="360px" gap="3" px="4" py="3"
			bg="kk.cardBg" border="1px solid" borderColor="kk.gold" borderRadius="lg" boxShadow="0 8px 32px rgba(0,0,0,0.5)">
			<Text fontSize="sm" color="kk.textPrimary" wordBreak="break-word">{message}</Text>
			<Box as="button" aria-label={uiText("Close")} onClick={() => onMessage(null)} alignSelf="start" color="kk.textSecondary" cursor="pointer" _hover={{ color: "kk.textPrimary" }}>×</Box>
		</Flex>
	)
}
