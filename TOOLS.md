# Interactive Tool Specification - PersonalAgents.com

## Tool Name
**Agent Readiness Quiz (2026 Edition)**

## Tool Type
Diagnostic Assessment / Quiz

## User Flow
1. **Entry:** User arrives from hero CTA or "/quiz" link.
2. **Step 1: Current Workflow:** "How much of your day is spent on repetitive digital tasks (email, scheduling, data entry)?" (Options: 0-20%, 20-50%, 50%+).
3. **Step 2: Tool Stack:** "Which ecosystem do you primarily live in?" (Options: Apple/iCloud, Google/Workspace, Microsoft/365, Open Source/Self-Hosted).
4. **Step 3: Privacy Comfort:** "How comfortable are you with an AI having local access to your encrypted data for better performance?" (Slider: Privacy-First to Performance-First).
5. **Step 4: Objective:** "What is your primary goal for an agent?" (Options: Time Saving, Creative Flow, Financial Management, Health/Wellness).
6. **Result Generation:** Calculating score based on "Agent Potential."

## Inputs & Outputs
- **Inputs:** 4-5 Multiple choice questions.
- **Outputs:** 
  - **Readiness Score:** (e.g., 85% - "Agent Native").
  - **Persona Profile:** (e.g., "The Power Delegator").
  - **Custom Recommendation:** Link to a specific agent framework (e.g., "You should start with a local-first GPP agent").
  - **CTA:** "Download the Full Agent Setup Guide (PDF)".

## Keystatic Integration
- The tool results and recommendations text are managed in `src/content/tools/quiz-results.mdoc`.
- This allows editors to update recommended tools as the 2026 landscape shifts without redeploying code.

## Tracking Events
- `quiz_start`
- `quiz_question_answered`
- `quiz_complete`
- `result_cta_click`

## Content Formatting Note
- Use a single `.mdoc` file for the quiz configuration.
- Ensure `git add` and `git commit` are run after any manual changes to the quiz logic in the CMS files.