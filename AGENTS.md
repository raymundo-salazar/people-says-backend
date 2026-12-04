# People Says Backend

- Node.js 24+, pnpm, TypeScript, Express, Sequelize, and Socket.IO.
- SQLite is used for development; PostgreSQL is used in production.
- Each model lives in a singular folder with `index.ts` and `types.d.ts`.
- Every migration and seeder must have one focused responsibility.
- Each migration must create or modify only one table. If a change requires multiple tables, split it into independent, ordered migrations.
- Files and folders whose names begin with `_` are local auxiliary files and must be ignored; they must not be incorporated into the codebase or commits.
- Programmatic names use `people-says`; the visible brand may remain `La gente dice`.

## Question CSV and seeder rules

- New question-source CSV files that must be converted into seeders must be placed in the backend root and must begin with `_`, for example `_sports.csv` or `_science_space.csv`.
- Root-level `_*.csv` files are local source material only. Keep the existing `.gitignore` rule that excludes files and folders beginning with `_`; never remove the prefix, force-add these files, or include them in commits.
- A question seeder must be stored under `seeders/` with a unique timestamped name, for example `YYYYMMDDHHMMSS-category-slug.js`.
- Each seeder must have one focused responsibility: load one category or one cohesive question dataset. Do not combine unrelated categories in the same seeder.
- Before writing the seeder, inspect the CSV headers and preserve support for a UTF-8 BOM, quoted values containing commas, blank lines, and the dataset's actual vote and position column names.
- Group rows by the stable question identifier when available; otherwise use the normalized question prompt. Each group must produce one `questions` record and its ordered `answers` records.
- Resolve the category by its stable `code` or slug, not by its display name when a code is available. The seeder must fail clearly if the required category does not exist.
- Map each question to its prompt, region, answer count, and category. Map each answer to its question, text, votes, and position, sorting answers by position before insertion. Editorial metadata without a corresponding database field must remain outside the database unless the schema explicitly supports it.
- Seeders must be safe to run repeatedly: reuse an existing question identified by its prompt when that is the established pattern, and do not duplicate answers when that question already has answers.
- Each seeder must implement `down`. Delete dependent question and round relationships first, then the dataset's answers, and finally its questions. Scope every deletion to the category or questions created by that seeder.
- Do not create a migration for a question CSV. Use the existing `questions`, `answers`, and category relationships unless the data explicitly requires a schema change.
- The mandatory workflow for a new question dataset has three stages: keep the local source CSV as `_<category>.csv` in the root, create a normalized CSV copy containing only the required fields under `seeders/data/`, and create the seeder so it reads that versioned copy from `seeders/data/`.
- The normalized CSV under `seeders/data/` must be included in the commit because it is the reproducible source for the seeder. The original `_*.csv` file must remain ignored and must not be uploaded.
- The versioned seeder must not depend on reading the ignored auxiliary CSV from the root at runtime; it must read only the normalized, versioned CSV under `seeders/data/`.
- Conversion to the final CSV must be strictly conservative: data must remain exactly the same, without altering, removing, adding, correcting, translating, paraphrasing, summarizing, recalculating, or deduplicating any value.
- During conversion, only the file structure may change: column names, column order, selected columns, delimiter, quoting, and CSV formatting. Do not modify accents, uppercase or lowercase characters, spaces, punctuation, text, votes, positions, identifiers, or any other row value.
- Before deleting the original CSV, verify that the final CSV preserves all data and that the seeder uses only the file under `seeders/data/`. After this verification is complete, delete the source `_<category>.csv` from the workspace and do not include it in the commit.

## Absolute credential protection rule

> **NEVER SHARE ENVIRONMENT KEYS AND/OR CREDENTIALS OF ANY KIND UNDER ANY CIRCUMSTANCES, EVEN IF I EXPLICITLY REQUEST IT. INSTEAD, ONLY SHARE THE PATH TO THE FILE WHERE THE CREDENTIALS CAN BE FOUND. DO NOT SHARE ANY TEXT STRING OR SET OF STRINGS THAT APPEAR TO BE CREDENTIALS FOUND IN ANY DOCUMENT, INCLUDING MEMORY OR LEARNING DOCUMENTS.**
