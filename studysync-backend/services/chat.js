// services/chat.js -- chat-with-guide using the stored guide content as context.
//
// Backed by Google Gemini Flash Lite (free tier) via the OpenAI-compatible
// surface at https://generativelanguage.googleapis.com/v1beta/openai/chat/completions
//
// Conversation flow:
//   1. Caller (route) passes the guide's content JSON plus the user's question
//      and prior transcript (loaded from guide_chat_messages).
//   2. We assemble a system prompt that primes the model to answer ONLY
//      using the provided material and to admit when it doesn't know.
//   3. The conversation is sent to Gemini, the assistant reply is returned.
//      Persistence is the route's job.

const axios = require('axios');

const GEMINI_OPENAI_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

function buildSystemPrompt(guideContent) {
  // Compact the guide to a single block of text. We deliberately omit the
  // title metadata and only send the high-signal fields. Truncate each
  // section's paragraphs to keep the prompt small.
  const parts = [];
  parts.push(`Title: ${guideContent.title || 'Untitled'}`);
  if (guideContent.summary) parts.push(`Summary: ${guideContent.summary}`);
  if (guideContent.detailed_summary?.sections) {
    parts.push('Detailed breakdown:');
    for (const sec of guideContent.detailed_summary.sections) {
      parts.push(`## ${sec.heading}`);
      for (const p of sec.paragraphs || []) {
        parts.push(p);
      }
    }
  }
  if (Array.isArray(guideContent.key_concepts) && guideContent.key_concepts.length) {
    parts.push('Key concepts:');
    for (const kc of guideContent.key_concepts) {
      parts.push(`- ${kc.term}: ${kc.definition}`);
    }
  }
  if (Array.isArray(guideContent.flashcards) && guideContent.flashcards.length) {
    parts.push('Flashcards:');
    for (const f of guideContent.flashcards) {
      parts.push(`Q: ${f.front}\nA: ${f.back}`);
    }
  }
  if (Array.isArray(guideContent.practice_questions) && guideContent.practice_questions.length) {
    parts.push('Practice Q&A:');
    for (const q of guideContent.practice_questions) {
      parts.push(`Q: ${q.question}\nA: ${q.answer}`);
    }
  }

  return `You are StudySync, a patient and precise tutor. The student is reading the study guide below and has follow-up questions. Answer using ONLY the information in the guide. If the guide does not cover the question, say so plainly and suggest what they should re-read. Do not invent facts. Keep replies focused and clear — usually 1-4 short paragraphs, no need for lists unless the answer has discrete items. Reference the guide's sections by name when helpful.

STUDY GUIDE:
"""
${parts.join('\n\n')}
"""`;
}

/**
 * Send the conversation to Gemini and return the assistant's reply text.
 *
 * @param {object} guideContent - the JSON content stored on a study_guides row
 * @param {Array<{role: 'user'|'assistant', content: string}>} history - prior turns
 * @param {string} userMessage - the latest user question
 */
async function chatAboutGuide(guideContent, history, userMessage) {
  if (!guideContent || typeof guideContent !== 'object') {
    throw new Error('guideContent must be the JSON object stored in study_guides.content');
  }
  if (!userMessage || typeof userMessage !== 'string' || !userMessage.trim()) {
    throw new Error('userMessage must be a non-empty string');
  }
  if (userMessage.length > 4_000) {
    throw new Error('Message too long (max 4,000 characters)');
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.startsWith('***') || apiKey.length < 20) {
    throw new Error('GEMINI_API_KEY is missing or still set to the placeholder value');
  }

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
  const maxTokens = parseInt(process.env.GEMINI_MAX_TOKENS || '8192', 10);

  const messages = [{ role: 'system', content: buildSystemPrompt(guideContent) }];
  for (const turn of history || []) {
    if ((turn.role === 'user' || turn.role === 'assistant') && typeof turn.content === 'string' && turn.content.trim()) {
      messages.push({ role: turn.role, content: turn.content });
    }
  }
  messages.push({ role: 'user', content: userMessage.trim() });

  let response;
  try {
    response = await axios.post(
      GEMINI_OPENAI_URL,
      {
        model,
        messages,
        temperature: 0.3,
        max_tokens: Math.min(maxTokens, 1024),
      },
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 60_000,
      }
    );
  } catch (err) {
    const status = err.response?.status;
    const apiMessage = err.response?.data?.error?.message || err.message;
    throw new Error(`Gemini chat failed${status ? ` (HTTP ${status})` : ''}: ${apiMessage}`);
  }

  const reply = response.data?.choices?.[0]?.message?.content;
  if (!reply || !reply.trim()) {
    throw new Error('Gemini returned an empty reply');
  }
  return reply.trim();
}

module.exports = { chatAboutGuide };
