// services/gemini.js -- Google Gemini Flash Lite (free tier) for both
// guide generation and session MCQ generation.
//
// Gemini exposes an OpenAI-compatible chat completions endpoint at
//   https://generativelanguage.googleapis.com/v1beta/openai/chat/completions
// which means we can keep the same request/response shape we used with Groq
// (system + user messages, max_tokens, temperature, response_format).
//
// Free-tier model: gemini-2.5-flash-lite. Get a key at
//   https://aistudio.google.com/apikey
//
// Exported functions (unchanged from the previous Groq-backed claude.js):
//   - generateStudyGuide(rawText)            -> { title, summary, detailed_summary, key_concepts, flashcards, practice_questions }
//   - generateSessionQuestions(guideContent) -> [{ id, prompt, choices[4], correct_index }, ...]

const axios = require('axios');

const GEMINI_OPENAI_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

// --- Phase 1: study guide generation ----------------------------------------

function buildPrompt(text) {
  return `You are an expert tutor. Read the study material below and produce a structured study guide.

Return ONLY valid JSON (no markdown, no code fences, no commentary) with this exact shape:
{
  "title": "<short descriptive title, max 80 chars>",
  "summary": "<2-4 sentence overview of the material>",
  "detailed_summary": {
    "sections": [
      {
        "heading": "<section title, e.g. 'Overview', 'Key Mechanisms', 'Historical Context'>",
        "paragraphs": [
          "<paragraph 1 — a full, well-developed explanation, 2-5 sentences>",
          "<paragraph 2 — a follow-up or related point, 2-5 sentences>"
        ]
      }
    ]
  },
  "key_concepts": [
    { "term": "<concept>", "definition": "<clear, concise explanation>" }
  ],
  "flashcards": [
    { "front": "<question or prompt>", "back": "<answer>" }
  ],
  "practice_questions": [
    { "question": "<open-ended or short-answer question>", "answer": "<model answer>" }
  ]
}

Guidelines for detailed_summary (the long-form breakdown):
- 3 to 6 sections, ordered logically for someone learning the material cold.
- Each section has 1-3 paragraphs (totalling roughly 400-900 words across the whole summary).
- Cover ALL the major ideas from the source, not just the most obvious ones.
- Define technical terms in plain language the first time they appear.
- Include relevant dates, names, formulas, or examples where applicable.
- Do NOT use markdown inside string values; the frontend renders each section/paragraph as plain text.

Guidelines for the other fields:
- 5 to 8 key_concepts
- 6 to 10 flashcards
- 5 to 8 practice_questions, increasing in difficulty
- Use plain text, no markdown inside string values

Study material:
"""
${text}
"""`;
}

function extractJson(text) {
  if (!text) throw new Error('Empty response from Gemini');

  let cleaned = text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first === -1 || last === -1 || last <= first) {
      throw new Error('Gemini response did not contain JSON');
    }
    return JSON.parse(cleaned.slice(first, last + 1));
  }
}

function extractJsonArray(text) {
  if (!text) throw new Error('Empty response from Gemini');

  let cleaned = text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  // Recursive helper: pull a real JS array out of whatever shape Gemini
  // returns under json_object mode. Handles bare arrays, wrapped objects,
  // double-encoded JSON strings, and a few common key name variants.
  function findArray(node, depth) {
    if (depth > 4) return null;
    if (Array.isArray(node)) return node;
    if (node && typeof node === 'object') {
      for (const key of ['questions', 'quiz', 'items', 'data', 'result', 'questions_array']) {
        if (key in node) {
          const found = findArray(node[key], depth + 1);
          if (found) return found;
        }
      }
    }
    if (typeof node === 'string') {
      const inner = node.trim();
      if (!inner) return null;
      if (inner.startsWith('[') || inner.startsWith('{')) {
        try {
          return findArray(JSON.parse(inner), depth + 1);
        } catch (_) { /* fall through */ }
      }
    }
    return null;
  }

  const arr = findArray(cleaned, 0);
  if (!arr) {
    const first = cleaned.indexOf('[');
    const last = cleaned.lastIndexOf(']');
    if (first !== -1 && last !== -1 && last > first) {
      try {
        const parsed = JSON.parse(cleaned.slice(first, last + 1));
        if (Array.isArray(parsed)) return parsed;
      } catch (_) { /* ignore */ }
    }
    throw new Error('Gemini response did not contain a JSON array of questions');
  }
  return arr;
}

/**
 * Call Gemini's OpenAI-compatible chat completions endpoint with JSON-mode.
 * `response_format: { type: 'json_object' }` is supported by Gemini's
 * OpenAI-compatible surface and forces the model to return valid JSON.
 */
async function callGemini(prompt, { maxTokens, temperature = 0.4, responseFormat = 'json_object' } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.startsWith('***') || apiKey.length < 20) {
    throw new Error('GEMINI_API_KEY is missing or still set to the placeholder value');
  }

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';

  const body = {
    model,
    messages: [
      { role: 'system', content: 'You output ONLY valid JSON. No markdown, no commentary, no code fences.' },
      { role: 'user', content: prompt },
    ],
    temperature,
    max_tokens: maxTokens,
  };
  if (responseFormat) {
    body.response_format = { type: responseFormat };
  }

  let response;
  try {
    response = await axios.post(GEMINI_OPENAI_URL, body, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 60_000,
    });
  } catch (err) {
    const status = err.response?.status;
    const apiMessage = err.response?.data?.error?.message || err.message;
    throw new Error(`Gemini API call failed${status ? ` (HTTP ${status})` : ''}: ${apiMessage}`);
  }

  const text = response.data?.choices?.[0]?.message?.content;
  if (!text) {
    const finish = response.data?.choices?.[0]?.finish_reason;
    throw new Error(`Gemini returned no text${finish ? ` (finish_reason=${finish})` : ''}`);
  }
  return text;
}

async function generateStudyGuide(rawText) {
  if (!rawText || typeof rawText !== 'string' || rawText.trim().length < 20) {
    throw new Error('Input text must be a non-empty string of at least 20 characters');
  }

  const maxTokens = parseInt(process.env.GEMINI_MAX_TOKENS || '8192', 10);
  const text = await callGemini(buildPrompt(rawText), { maxTokens, temperature: 0.4 });
  const guide = extractJson(text);

  for (const key of ['title', 'summary', 'key_concepts', 'flashcards', 'practice_questions']) {
    if (!(key in guide)) {
      throw new Error(`Gemini response missing required field: ${key}`);
    }
  }

  // detailed_summary is optional in the prompt — backfill a sensible default
  // if the model skipped it so the frontend can rely on the field existing.
  if (!guide.detailed_summary || typeof guide.detailed_summary !== 'object' || !Array.isArray(guide.detailed_summary.sections)) {
    guide.detailed_summary = {
      sections: [
        {
          heading: 'Overview',
          paragraphs: [guide.summary || 'No detailed summary was generated.'],
        },
      ],
    };
  }

  return guide;
}

// --- Phase 2: session MCQ generation ----------------------------------------

function compactGuide(guideContent) {
  const parts = [];
  if (guideContent.summary) parts.push(`Summary:\n${guideContent.summary}`);
  if (Array.isArray(guideContent.key_concepts)) {
    parts.push('Key concepts:\n' + guideContent.key_concepts
      .map((kc) => `- ${kc.term}: ${kc.definition}`).join('\n'));
  }
  if (Array.isArray(guideContent.flashcards)) {
    parts.push('Flashcards:\n' + guideContent.flashcards
      .map((f, i) => `${i + 1}. Q: ${f.front}\n   A: ${f.back}`).join('\n'));
  }
  if (Array.isArray(guideContent.practice_questions)) {
    parts.push('Practice questions (existing):\n' + guideContent.practice_questions
      .map((q, i) => `${i + 1}. ${q.question}\n   Answer: ${q.answer}`).join('\n'));
  }
  return parts.join('\n\n');
}

function buildSessionPrompt(guideContent, count) {
  const n = Math.min(10, Math.max(5, count || 7));
  return `You are designing a competitive multi-player quiz. Given the study material below, generate exactly ${n} multiple-choice questions suitable for a timed quiz.

Return ONLY a JSON object with a single key "questions" whose value is an array (no markdown, no code fences, no commentary). Each element MUST have this exact shape:
{
  "id": <integer 0-${n - 1}>,
  "prompt": "<the question text>",
  "choices": ["<choice A>", "<choice B>", "<choice C>", "<choice D>"],
  "correct_index": <integer 0-3, the index into the choices array that is correct>
}

Rules:
- Exactly 4 choices per question.
- Only one correct answer per question.
- Mix difficulty levels; the last 2 questions should be the hardest.
- Distractors must be plausible but unambiguously wrong.
- Do not repeat questions verbatim from the existing practice_questions below.
- Use plain text, no markdown inside strings.

Study material:
"""
${compactGuide(guideContent)}
"""`;
}

async function generateSessionQuestions(guideContent, count = 7) {
  if (!guideContent || typeof guideContent !== 'object') {
    throw new Error('guideContent must be the JSON object stored in study_guides.content');
  }

  const maxTokens = parseInt(process.env.GEMINI_MAX_TOKENS || '8192', 10);
  const text = await callGemini(buildSessionPrompt(guideContent, count), { maxTokens, temperature: 0.6 });
  const questions = extractJsonArray(text);

  if (!Array.isArray(questions) || questions.length < 5 || questions.length > 10) {
    throw new Error(`Expected 5-10 questions from Gemini, got ${questions?.length}`);
  }

  questions.forEach((q, i) => {
    if (typeof q.prompt !== 'string' || !q.prompt.trim()) {
      throw new Error(`Question ${i} missing prompt`);
    }
    if (!Array.isArray(q.choices) || q.choices.length !== 4) {
      throw new Error(`Question ${i} must have exactly 4 choices`);
    }
    if (!q.choices.every((c) => typeof c === 'string' && c.trim())) {
      throw new Error(`Question ${i} has empty choices`);
    }
    if (!Number.isInteger(q.correct_index) || q.correct_index < 0 || q.correct_index > 3) {
      throw new Error(`Question ${i} has invalid correct_index`);
    }
    q.id = i;
  });

  return questions;
}

module.exports = {
  generateStudyGuide,
  generateSessionQuestions,
};
