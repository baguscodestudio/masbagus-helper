const fs = require('fs');
const path = require('path');
const { EmbedBuilder, MessageFlags } = require('discord.js');

const GIVEAWAYS_FILE = path.join(__dirname, '..', 'giveaways.json');
const MAX_TIMEOUT = 2147483647;
const giveaways = new Map();
const giveawayTimers = new Map();
const wonUsersByCode = new Map();
const codeEndQueues = new Map();

function saveGiveaways() {
	const data = Array.from(giveaways.values());
	fs.writeFileSync(GIVEAWAYS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function loadGiveaways() {
	try {
		const raw = fs.readFileSync(GIVEAWAYS_FILE, 'utf8');
		const data = JSON.parse(raw);
		giveaways.clear();
		for (const g of data) {
			giveaways.set(g.messageId, g);
		}
	} catch {
		console.log('No giveaways.json found, starting fresh.');
	}
}

async function fetchAllReactionUsers(reaction) {
	const allUsers = new Map();
	let after;
	while (true) {
		const options = { limit: 100 };
		if (after) options.after = after;
		const batch = await reaction.users.fetch(options);
		if (batch.size === 0) break;
		for (const [id, user] of batch) {
			allUsers.set(id, user);
		}
		if (batch.size < 100) break;
		after = batch.last().id;
	}
	return [...allUsers.values()];
}

async function getMissingGuilds(client, guildIds, userId) {
	const uniqueIds = [...new Set(guildIds.filter(Boolean))];
	const missing = [];
	for (const guildId of uniqueIds) {
		const guild = await client.guilds.fetch(guildId).catch(() => null);
		if (!guild) {
			missing.push(guildId);
			continue;
		}
		const member = await guild.members.fetch(userId).catch(() => null);
		if (!member) {
			missing.push(guild.name);
		}
	}
	return missing;
}

async function pickEligibleWinners(
	client,
	participantIds,
	winnersCount,
	requiredGuildIds = [],
	onSkip = null,
) {
	const uniqueGuildIds = [...new Set(requiredGuildIds.filter(Boolean))];
	const shuffled = [...participantIds].sort(() => Math.random() - 0.5);
	const winners = [];

	for (const userId of shuffled) {
		if (winners.length >= winnersCount) break;
		if (uniqueGuildIds.length > 1) {
			const missing = await getMissingGuilds(client, uniqueGuildIds, userId);
			if (missing.length > 0) {
				if (onSkip) await onSkip(userId, missing);
				continue;
			}
		}
		winners.push(userId);
	}

	return winners;
}

function getLinkedGiveaways(code) {
	if (!code) return [];
	const normalized = code.trim().toLowerCase();
	if (!normalized) return [];
	return Array.from(giveaways.values()).filter((g) => g.code === normalized);
}

function buildActiveEmbed({
	prize,
	description,
	winnersCount,
	code,
	requiredServerLine,
	endTime,
	hostText,
}) {
	const endTimestamp = Math.floor(endTime / 1000);
	const lines = [code ? `**Prize:**\n${prize}` : `**Prize:** ${prize}`];
	if (description) lines.push(`**Description:** ${description}`);
	if (!code) lines.push(`**Winners:** ${winnersCount} winner(s)`);
	if (requiredServerLine) {
		lines.push(`**Required Server(s):** ${requiredServerLine}`);
	}
	lines.push(`**Ends:** <t:${endTimestamp}:R> (<t:${endTimestamp}:f>)`);
	lines.push(`**Hosted by:** ${hostText}`);

	return new EmbedBuilder()
		.setColor('#4dabf7')
		.setTitle('🎉 Giveaway')
		.setDescription(lines.join('\n'))
		.setFooter({ text: 'React 🎉 to enter!' })
		.setTimestamp(endTime);
}

function formatServerLabel(guildName, inviteUrl) {
	return inviteUrl ? `[${guildName}](${inviteUrl})` : guildName;
}

function formatLinkedPrizeEntry(guildName, inviteUrl, winnersCount, prize) {
	return `- ${formatServerLabel(guildName, inviteUrl)} — ${winnersCount}x ${prize}`;
}

async function createChannelInvite(channel) {
	try {
		const invite = await channel.createInvite({ maxAge: 0, maxUses: 0 });
		return invite.url;
	} catch {
		return null;
	}
}

async function syncLinkedGiveaways(client, code) {
	const linked = getLinkedGiveaways(code);
	if (linked.length === 0) return null;

	const guildMap = new Map();
	for (const g of linked) {
		if (!g.guildId) continue;
		const existing = guildMap.get(g.guildId);
		if (existing) {
			if (!existing.inviteUrl && g.inviteUrl) {
				existing.inviteUrl = g.inviteUrl;
			}
			continue;
		}
		let name = g.guildName;
		if (!name) {
			const fetched = await client.guilds.fetch(g.guildId).catch(() => null);
			name = fetched?.name ?? g.guildId;
		}
		guildMap.set(g.guildId, { name, inviteUrl: g.inviteUrl ?? null });
	}

	const combinedPrize = linked
		.filter((g) => g.prize)
		.map((g) => {
			const info = guildMap.get(g.guildId);
			const name = info?.name ?? g.guildName ?? 'Server';
			const inviteUrl = g.inviteUrl ?? info?.inviteUrl ?? null;
			return formatLinkedPrizeEntry(
				name,
				inviteUrl,
				g.winnersCount ?? 1,
				g.prize,
			);
		})
		.join('\n');

	const requiredServerLine =
		guildMap.size > 0
			? Array.from(guildMap.entries())
					.map(
						([gid, info]) =>
							`${formatServerLabel(info.name, info.inviteUrl)} (\`${gid}\`)`,
					)
					.join(', ')
			: null;

	for (const g of linked) {
		try {
			const channel = await client.channels.fetch(g.channelId).catch(() => null);
			if (!channel || !channel.isTextBased()) continue;
			const message = await channel.messages.fetch(g.messageId).catch(() => null);
			if (!message) continue;
			if (message.embeds[0]?.title === '🎉 Giveaway Ended') continue;

			const updatedEmbed = buildActiveEmbed({
				prize: combinedPrize,
				description: g.description,
				winnersCount: g.winnersCount,
				code: g.code,
				requiredServerLine,
				endTime: g.endTime,
				hostText: g.hostText,
			});

			await message.edit({ embeds: [updatedEmbed] });
		} catch (err) {
			console.error(`Error syncing linked giveaway ${g.messageId}:`, err);
		}
	}

	return {
		combinedPrize,
		requiredServerLine,
		guildIds: Array.from(guildMap.keys()),
		count: linked.length,
	};
}

function clearGiveawayTimer(messageId) {
	const timer = giveawayTimers.get(messageId);
	if (timer) {
		clearTimeout(timer);
		giveawayTimers.delete(messageId);
	}
}

function scheduleEnd(client, channelId, messageId, endTime) {
	clearGiveawayTimer(messageId);

	const remaining = endTime - Date.now();
	if (remaining <= 0) {
		endGiveaway(client, channelId, messageId);
		return;
	}

	console.log(
		`[Timeout] Giveaway ${messageId} ends in ${Math.round(remaining / 1000)}s`,
	);

	if (remaining > MAX_TIMEOUT) {
		const timer = setTimeout(() => {
			giveawayTimers.delete(messageId);
			scheduleEnd(client, channelId, messageId, endTime);
		}, MAX_TIMEOUT);
		giveawayTimers.set(messageId, timer);
		return;
	}

	const timer = setTimeout(() => {
		giveawayTimers.delete(messageId);
		console.log(`[Timeout] Ending giveaway ${messageId}`);
		endGiveaway(client, channelId, messageId);
	}, remaining);
	giveawayTimers.set(messageId, timer);
}

function parseDuration(input) {
	const match = input
		.trim()
		.match(/^(\d+)\s*(d(ays?)?|h(ours?)?|m(in(utes?)?)?|s(ec(onds?)?)?)$/i);
	if (!match) return null;
	const value = parseInt(match[1], 10);
	const unit = match[2].toLowerCase()[0];
	switch (unit) {
		case 'd':
			return value * 86400000;
		case 'h':
			return value * 3600000;
		case 'm':
			return value * 60000;
		case 's':
			return value * 1000;
		default:
			return null;
	}
}

async function startGiveaway(
	interaction,
	durationStr,
	winnersStr,
	prize,
	description,
	codeInput = '',
) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const durationMs = parseDuration(durationStr);
	if (!durationMs) {
		await interaction.editReply(
			'Invalid duration! Use format like `10 minutes`, `1 hour`, `2 days`.',
		);
		return;
	}

	const winnersCount = parseInt(winnersStr, 10);
	if (isNaN(winnersCount) || winnersCount < 1) {
		await interaction.editReply(
			'Invalid number of winners! Must be at least 1.',
		);
		return;
	}

	if (!interaction.channel || !interaction.channel.isTextBased()) {
		await interaction.editReply('Error: Could not find a valid channel.');
		return;
	}

	const normalizedCode = codeInput ? codeInput.trim().toLowerCase() : null;
	if (normalizedCode && getLinkedGiveaways(normalizedCode).length > 0) {
		await interaction.editReply(
			`Code \`${normalizedCode}\` is already in use by an active giveaway. Use \`/joingiveaway\` to join it.`,
		);
		return;
	}

	const endTime = Date.now() + durationMs;
	const channel = interaction.channel;
	const guildId = channel.guildId ?? null;
	const guildName = interaction.guild?.name ?? guildId ?? 'Unknown Server';
	const hostText = `${interaction.user}`;
	const inviteUrl = normalizedCode ? await createChannelInvite(channel) : null;

	const initialRequiredServerLine =
		normalizedCode && guildId
			? `${formatServerLabel(guildName, inviteUrl)} (\`${guildId}\`)`
			: null;
	const initialPrize = normalizedCode
		? formatLinkedPrizeEntry(guildName, inviteUrl, winnersCount, prize)
		: prize;

	const embed = buildActiveEmbed({
		prize: initialPrize,
		description,
		winnersCount,
		code: normalizedCode,
		requiredServerLine: initialRequiredServerLine,
		endTime,
		hostText,
	});

	const message = await channel.send({ embeds: [embed] });
	await message.react('🎉');

	giveaways.set(message.id, {
		channelId: channel.id,
		messageId: message.id,
		guildId,
		guildName,
		inviteUrl,
		prize,
		description: description || null,
		winnersCount,
		hostText,
		endTime,
		code: normalizedCode,
	});
	saveGiveaways();

	scheduleEnd(interaction.client, channel.id, message.id, endTime);

	if (normalizedCode) {
		await interaction.editReply(
			`Giveaway started with code \`${normalizedCode}\`! Other servers can use \`/joingiveaway\` with this code to join. 🎉`,
		);
	} else {
		await interaction.editReply('Giveaway started! 🎉');
	}
}

async function joinGiveaway(
	interaction,
	codeInput,
	winnersStr,
	prize,
	description,
) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const normalizedCode = codeInput.trim().toLowerCase();
	const linked = getLinkedGiveaways(normalizedCode);
	if (linked.length === 0) {
		await interaction.editReply(
			`No active giveaway found with code \`${normalizedCode}\`.`,
		);
		return;
	}

	const winnersCount = parseInt(winnersStr, 10);
	if (isNaN(winnersCount) || winnersCount < 1) {
		await interaction.editReply(
			'Invalid number of winners! Must be at least 1.',
		);
		return;
	}

	if (!interaction.channel || !interaction.channel.isTextBased()) {
		await interaction.editReply('Error: Could not find a valid channel.');
		return;
	}

	const endTime = linked[0].endTime;
	const channel = interaction.channel;
	const guildId = channel.guildId ?? null;
	const guildName = interaction.guild?.name ?? guildId ?? 'Unknown Server';
	const hostText = `${interaction.user}`;
	const inviteUrl = await createChannelInvite(channel);

	const embed = buildActiveEmbed({
		prize: formatLinkedPrizeEntry(guildName, inviteUrl, winnersCount, prize),
		description,
		winnersCount,
		code: normalizedCode,
		requiredServerLine: guildId
			? `${formatServerLabel(guildName, inviteUrl)} (\`${guildId}\`)`
			: null,
		endTime,
		hostText,
	});

	const message = await channel.send({ embeds: [embed] });
	await message.react('🎉');

	giveaways.set(message.id, {
		channelId: channel.id,
		messageId: message.id,
		guildId,
		guildName,
		inviteUrl,
		prize,
		description: description || null,
		winnersCount,
		hostText,
		endTime,
		code: normalizedCode,
	});
	saveGiveaways();

	const syncResult = await syncLinkedGiveaways(
		interaction.client,
		normalizedCode,
	);

	scheduleEnd(interaction.client, channel.id, message.id, endTime);

	await interaction.editReply(
		`Joined giveaway \`${normalizedCode}\` (${syncResult?.count ?? linked.length + 1} servers synced)! 🎉`,
	);
}

async function endGiveaway(client, channelId, messageId) {
	clearGiveawayTimer(messageId);
	const saved = giveaways.get(messageId);
	if (!saved) return;
	const code = saved.code ?? null;

	const run = async () => {
		if (!giveaways.has(messageId)) return;
		const linkedGuildIds = code
			? getLinkedGiveaways(code).map((g) => g.guildId)
			: [];

		giveaways.delete(messageId);
		saveGiveaways();

		try {
			const channel = await client.channels.fetch(channelId);
			if (!channel || !channel.isTextBased()) return;

			const message = await channel.messages.fetch(messageId);

			// Skip if already ended
			const existingEmbed = message.embeds[0];
			if (existingEmbed?.title === '🎉 Giveaway Ended') return;

			const desc = existingEmbed?.description ?? '';
			const prizeBlockMatch = desc.match(
				/\*\*Prize:\*\*\s*([\s\S]*?)(?=\n\*\*(?:Description|Winners|Required Server|Ends|Hosted by):)/,
			);
			const prizeDisplay =
				prizeBlockMatch?.[1]?.trim() ?? saved?.prize ?? 'Unknown';
			const ownPrize = saved?.prize ?? prizeDisplay;
			const winPrizeText = code ? `1x ${ownPrize}` : ownPrize;
			const winnersMatch = desc.match(/\*\*Winners:\*\* (\d+)/);
			const descriptionMatch = desc.match(/\*\*Description:\*\* (.+)/);
			const description = descriptionMatch?.[1] ?? saved?.description ?? null;
			const winnersCount = parseInt(
				winnersMatch?.[1] ?? String(saved?.winnersCount ?? 1),
				10,
			);
			const hostMatch = desc.match(/\*\*Hosted by:\*\* (.+)/);
			const hostText = hostMatch?.[1] ?? saved?.hostText ?? 'Unknown';
			const endsMatch = desc.match(/\*\*Ends:\*\* (.+)/);
			const endsText = endsMatch?.[1] ?? '';
			const requiredServerMatch = desc.match(
				/\*\*Required Server(?:\(s\))?:\*\* (.+)/,
			);
			const requiredServerLine = requiredServerMatch?.[1] ?? null;
			const parsedGuildIds = requiredServerLine
				? [...requiredServerLine.matchAll(/\(`(\d+)`\)/g)].map((m) => m[1])
				: [];

			const allRequiredGuildIds = [
				...new Set(
					[channel.guildId, ...linkedGuildIds, ...parsedGuildIds].filter(
						Boolean,
					),
				),
			];

			// Get 🎉 reaction users (excluding bot and users who already won in another server with the same code)
			const reaction = message.reactions.cache.get('🎉');
			const alreadyWon = code ? wonUsersByCode.get(code) : null;
			let participantIds = [];
			if (reaction) {
				const users = await fetchAllReactionUsers(reaction);
				participantIds = users
					.filter((u) => u.id !== client.user.id)
					.filter((u) => !alreadyWon?.has(u.id))
					.map((u) => u.id);
			}

			// Auto-reroll: skip participants who are not in all required servers
			const winners = await pickEligibleWinners(
				client,
				participantIds,
				winnersCount,
				allRequiredGuildIds,
				async (userId, missingGuilds) => {
					await channel.send(
						`⚠️ **Auto-reroll:** <@${userId}> is not eligible (not in server(s): **${missingGuilds.join(', ')}**), rerolling...`,
					);
				},
			);

			if (code && winners.length > 0) {
				if (!wonUsersByCode.has(code)) wonUsersByCode.set(code, new Set());
				for (const id of winners) wonUsersByCode.get(code).add(id);
			}

			if (winners.length > 0) {
				await channel.send(
					`🎉 Congratulations ${winners
						.map((id) => `<@${id}>`)
						.join(', ')}! You won **${winPrizeText}**!`,
				);
			} else {
				await channel.send('No eligible participants entered the giveaway.');
			}

			const endedLines = [
				prizeDisplay.includes('\n') || prizeDisplay.startsWith('- ')
					? `**Prize:**\n${prizeDisplay}`
					: `**Prize:** ${prizeDisplay}`,
			];
			if (description) endedLines.push(`**Description:** ${description}`);
			endedLines.push(
				`**Winners:** ${
					winners.length > 0
						? winners.map((id) => `<@${id}>`).join(', ')
						: 'No participants'
				}`,
			);
			if (requiredServerLine) {
				endedLines.push(`**Required Server(s):** ${requiredServerLine}`);
			}
			if (endsText) endedLines.push(`**Ends:** ${endsText}`);
			endedLines.push(`**Hosted by:** ${hostText}`);

			const endedEmbed = new EmbedBuilder()
				.setColor('#808080')
				.setTitle('🎉 Giveaway Ended')
				.setDescription(endedLines.join('\n'))
				.setFooter({ text: 'Giveaway ended' })
				.setTimestamp();

			await message.edit({ embeds: [endedEmbed] });
		} catch (e) {
			console.error('Error ending giveaway:', e);
		}
	};

	if (code) {
		const prev = codeEndQueues.get(code) ?? Promise.resolve();
		const next = prev.then(run, run);
		codeEndQueues.set(code, next);
		await next;
		if (
			codeEndQueues.get(code) === next &&
			getLinkedGiveaways(code).length === 0
		) {
			codeEndQueues.delete(code);
			wonUsersByCode.delete(code);
		}
	} else {
		await run();
	}
}

function initGiveawayCron(client) {
	loadGiveaways();
	if (giveaways.size > 0) {
		console.log(
			`Loaded ${giveaways.size} active giveaway(s) from file — scheduling with setTimeout`,
		);
		for (const [, data] of giveaways) {
			scheduleEnd(client, data.channelId, data.messageId, data.endTime);
		}
	}
}

function getRequiredGuildIds(messageId) {
	if (giveaways.size === 0) {
		loadGiveaways();
	}
	const g = giveaways.get(messageId);
	if (!g?.code) return [];
	const guildIds = [
		...new Set(
			getLinkedGiveaways(g.code)
				.map((item) => item.guildId)
				.filter(Boolean),
		),
	];
	return guildIds.length > 1 ? guildIds : [];
}

function getGiveawayById(messageId) {
	return giveaways.get(messageId) ?? null;
}

function getAccessibleGiveaways(guildId, codeInput = '') {
	const all = Array.from(giveaways.values());
	const normalizedCode = codeInput ? codeInput.trim().toLowerCase() : '';

	const guildCodes = new Set(
		all
			.filter((g) => g.guildId === guildId && g.code)
			.map((g) => g.code),
	);

	if (normalizedCode) {
		if (!guildCodes.has(normalizedCode)) return [];
		return all.filter((g) => g.code === normalizedCode);
	}

	return all.filter(
		(g) => g.guildId === guildId || (g.code && guildCodes.has(g.code)),
	);
}

function isGiveawayAccessible(guildId, messageId) {
	const target = giveaways.get(messageId);
	if (!target) return false;
	if (target.guildId === guildId) return true;
	if (!target.code) return false;
	return getLinkedGiveaways(target.code).some((g) => g.guildId === guildId);
}

async function removeGiveawayPrize(client, messageId) {
	const target = giveaways.get(messageId);
	if (!target) {
		return { ok: false, reason: 'not_found' };
	}

	clearGiveawayTimer(messageId);
	giveaways.delete(messageId);
	saveGiveaways();

	let messageDeleted = false;
	try {
		const channel = await client.channels.fetch(target.channelId).catch(() => null);
		if (channel && channel.isTextBased()) {
			const message = await channel.messages.fetch(target.messageId).catch(() => null);
			if (message) {
				try {
					await message.delete();
					messageDeleted = true;
				} catch (deleteErr) {
					console.error(
						`Error deleting removed giveaway message ${target.messageId}:`,
						deleteErr,
					);
					const cancelledEmbed = new EmbedBuilder()
						.setColor('#808080')
						.setTitle('🎉 Giveaway Removed')
						.setDescription(
							`This prize (**${target.winnersCount ?? 1}x ${target.prize}**) was removed from the giveaway.`,
						)
						.setTimestamp();
					await message.edit({ embeds: [cancelledEmbed] }).catch(() => null);
				}
			}
		}
	} catch (err) {
		console.error(`Error cleaning up removed giveaway ${target.messageId}:`, err);
	}

	let syncResult = null;
	if (target.code) {
		syncResult = await syncLinkedGiveaways(client, target.code);
	}

	return {
		ok: true,
		removed: target,
		messageDeleted,
		remainingCount: syncResult?.count ?? 0,
	};
}

module.exports = {
	startGiveaway,
	joinGiveaway,
	endGiveaway,
	removeGiveawayPrize,
	getGiveawayById,
	getAccessibleGiveaways,
	isGiveawayAccessible,
	initGiveawayCron,
	getMissingGuilds,
	pickEligibleWinners,
	fetchAllReactionUsers,
};
