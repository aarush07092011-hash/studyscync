-- StudySync Database Schema
-- Run this once before starting the server:
--   psql -U postgres -d studysync -f schema.sql

-- Users table: stores login + profile info
CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    email         VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    username      VARCHAR(50)  UNIQUE NOT NULL,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- StudyGuides table: one row per generated guide
-- content stores the full structured JSON from Claude (summary, key_concepts, flashcards, practice_questions)
CREATE TABLE IF NOT EXISTS study_guides (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      VARCHAR(255) NOT NULL,
    content    JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Index for fast lookup of a user's guides
CREATE INDEX IF NOT EXISTS idx_study_guides_user_id ON study_guides(user_id);
CREATE INDEX IF NOT EXISTS idx_study_guides_created_at ON study_guides(created_at DESC);