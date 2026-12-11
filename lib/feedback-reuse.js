'use strict'

const crypto = require('node:crypto')

function stableJSON(value) {
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : stableJSON(value)).digest('hex')
}

function coursewareIdentity(courseware) {
  if (!courseware) return null
  const files = Array.isArray(courseware.files) && courseware.files.length ? courseware.files : [courseware]
  return files.map((file) => ({
    source: file.sourceDigest || (Buffer.isBuffer(file.buffer) && file.buffer.length ? digest(file.buffer) : ''),
    pages: file.selectedPdfPages || [],
    text: digest(String(file.extractedText || '')),
    images: [
      ...(file.isImage && file.dataUrl ? [{ page: null, digest: digest(file.dataUrl) }] : []),
      ...(file.visionImages || []).map((image) => ({ page: image.pageNumber ?? null, digest: digest(String(image.dataUrl || '')) }))
    ]
  }))
}

// Called with a single-student payload produced by the production batch
// builder. That builder retains duplicate-name ambiguity and filters scores by
// ID. All semantic inputs remain in the key, including custom instructions.
function studentFeedbackKey(owner, payload, materialIdentity, config = {}) {
  const {
    generationRequestId, supportsGenerationProgress, supportsPartialFeedback,
    reuseUnchangedFeedbacks, feedbackIdentityRoster, materialId, coursewareMeta,
    clientPdfText, classCategory, ...semanticInput
  } = payload
  return digest(['student-feedback-v3-teacher-voice', owner, config.provider, config.baseUrl || '', config.model,
    materialIdentity, semanticInput])
}

function validSavedFeedback(item, student) {
  return Boolean(item && student && item.studentId === student.id && item.name === student.name
    && typeof item.feedback === 'string' && item.feedback.trim()
    && item.templateFields && typeof item.templateFields === 'object'
    && ['courseContent', 'courseKnowledgePoint', 'performanceText', 'personalizedRemark', 'learningSuggestion', 'subject']
      .every((key) => typeof item.templateFields[key] === 'string'))
}

module.exports = { stableJSON, digest, coursewareIdentity, studentFeedbackKey, validSavedFeedback }
